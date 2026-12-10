import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { McpServer } from "@agentclientprotocol/sdk";
import type { LanguageModelV3CallOptions, LanguageModelV3FunctionTool } from "@ai-sdk/provider";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";

const LOOPBACK = "127.0.0.1";
const MCP_PATH = "/mcp";
/** The MCP server name Grok sees; the agent profile allows `mcp__opencode__*` (ADR 0001, D3). */
const SERVER_NAME = "opencode";
const BEARER_PREFIX = "Bearer ";
/** T1: calls are held and resolved by the next `doStream` in T2. */
const NOT_IMPLEMENTED = "not implemented yet";

/** One OpenCode tool as the bridge lists it: plain JSON Schema, the shape OpenCode already provides. */
export interface BridgeTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
}

/** The loopback MCP server of one Grok process (ADR 0001, D3; issue #7 S1, S2, S7). */
export interface ToolBridge {
  /** The ACP `mcpServers` entry to pass in `session/new`. */
  readonly mcpServer: McpServer;
  /** Replaces the tools listed from now on: the OpenCode tools offered for the current step. */
  setTools(tools: readonly BridgeTool[]): void;
  /** Stops listening; later requests fail to connect. */
  close(): Promise<void>;
}

/**
 * Starts the tool bridge: a streamable HTTP MCP server on loopback, guarded by a per-instance bearer secret
 * (S1). Only requests carrying the secret reach MCP; every request gets a fresh MCP server and transport
 * (stateless pattern) over the bridge's current tool list.
 */
export async function startToolBridge(): Promise<ToolBridge> {
  const secret = randomBytes(32).toString("hex");
  let listed: readonly BridgeTool[] = [];
  const liveTransports = new Set<StreamableHTTPServerTransport>();

  const http = createServer((req, res) => {
    void handle(req, res);
  });
  // Held tool calls (T2) wait minutes on this server; Node's 300 s request timeout would kill them (S5).
  http.requestTimeout = 0;

  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, LOOPBACK, () => {
      http.off("error", reject);
      resolve();
    });
  });

  const address = http.address();
  if (typeof address !== "object" || address === null || address.address !== LOOPBACK) {
    http.close();
    throw new Error(`the tool bridge must listen on ${LOOPBACK} only`);
  }

  let closing = false;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!authorized(req, secret)) {
      res.writeHead(401).end();
      return;
    }
    const { pathname } = new URL(req.url ?? "/", `http://${LOOPBACK}`);
    if (pathname !== MCP_PATH) {
      res.writeHead(404).end();
      return;
    }

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    liveTransports.add(transport);
    const server = new Server({ name: SERVER_NAME, version: "0.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: listed.map(listedTool) }));
    server.setRequestHandler(CallToolRequestSchema, () => ({
      content: [{ type: "text", text: NOT_IMPLEMENTED }],
      isError: true,
    }));
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) res.writeHead(500).end();
      else if (!res.writableEnded) res.end();
    } finally {
      liveTransports.delete(transport);
      await server.close();
    }
  }

  return {
    mcpServer: {
      type: "http",
      name: SERVER_NAME,
      url: `http://${LOOPBACK}:${address.port}${MCP_PATH}`,
      headers: [{ name: "Authorization", value: `${BEARER_PREFIX}${secret}` }],
    },
    setTools(tools) {
      listed = [...tools];
    },
    async close() {
      if (closing) return;
      closing = true;
      await Promise.all([...liveTransports].map((transport) => transport.close()));
      http.close();
      // Drop keep-alive connections so the port is really free and clients see a refused connection.
      http.closeAllConnections();
    },
  };
}

function authorized(req: IncomingMessage, secret: string): boolean {
  const header = req.headers.authorization;
  if (typeof header !== "string" || !header.startsWith(BEARER_PREFIX)) return false;
  const presented = Buffer.from(header.slice(BEARER_PREFIX.length), "utf8");
  const expected = Buffer.from(secret, "utf8");
  // `timingSafeEqual` needs equal lengths; a different length is already a mismatch.
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

function listedTool(tool: BridgeTool): Tool {
  return {
    name: tool.name,
    ...(tool.description === undefined ? {} : { description: tool.description }),
    // The MCP tool schema requires `type: "object"`; a schema missing it gets the default.
    inputSchema: (tool.inputSchema.type === undefined ? { type: "object" } : tool.inputSchema) as Tool["inputSchema"],
  };
}

/**
 * Maps the tools of a `doStream` call to bridge tools (T7): only `type: "function"` tools can be bridged,
 * because provider-defined tools have no JSON Schema for OpenCode to run.
 */
export function toBridgeTools(tools: LanguageModelV3CallOptions["tools"]): BridgeTool[] {
  return (tools ?? [])
    .filter((tool): tool is LanguageModelV3FunctionTool => tool.type === "function")
    .map((tool) => ({
      name: tool.name,
      ...(tool.description === undefined ? {} : { description: tool.description }),
      inputSchema: tool.inputSchema,
    }));
}