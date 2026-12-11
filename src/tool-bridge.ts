import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { McpServer } from "@agentclientprotocol/sdk";
import type { LanguageModelV3CallOptions, LanguageModelV3FunctionTool } from "@ai-sdk/provider";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";

const LOOPBACK = "127.0.0.1";
const MCP_PATH = "/mcp";
/** The MCP server name Grok sees; the agent profile allows `mcp__opencode__*` (ADR 0001, D3). */
const SERVER_NAME = "opencode";
const BEARER_PREFIX = "Bearer ";
/** Answers for `tools/call` requests the bridge cannot hold (S3). */
const NO_HANDLER = "No OpenCode step is waiting for tool calls";
const ONE_CALL_AT_A_TIME = "Only one tool call at a time";
const BRIDGE_CLOSED = "Tool bridge closed";

/**
 * Timeout settings the bridge's http server applies (S5): held tool calls wait minutes on this server,
 * so the request timeout is off; the other values are Node's defaults, which only bound the wait for
 * the request headers and idle keep-alive connections.
 */
export const BRIDGE_SERVER_TIMEOUTS = {
  requestTimeout: 0,
  headersTimeout: 60_000,
  timeout: 0,
  keepAliveTimeout: 5_000,
} as const;

/** One OpenCode tool as the bridge lists it: plain JSON Schema, the shape OpenCode already provides. */
export interface BridgeTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
}

/** A `tools/call` the bridge holds until OpenCode answers it (S3). */
export interface HeldCall {
  readonly toolName: string;
  /** The `arguments` of the `tools/call`. */
  readonly input: unknown;
  /** Aborts if the HTTP client disconnects or the bridge closes. */
  readonly signal: AbortSignal;
  /** Answers the call with `result`. Idempotent: later calls are ignored. */
  resolve(result: CallToolResult): void;
}

/** The bridge's bookkeeping for one held call. */
interface HeldEntry {
  readonly controller: AbortController;
  readonly res: ServerResponse;
  settled: boolean;
  /** Settles the pending JSON-RPC response exactly once and frees the slot. */
  settle(result: CallToolResult): void;
}

/** The loopback MCP server of one Grok process (ADR 0001, D3; issue #7 S1, S2, S7). */
export interface ToolBridge {
  /** The ACP `mcpServers` entry to pass in `session/new`. */
  readonly mcpServer: McpServer;
  /** Replaces the tools listed from now on: the OpenCode tools offered for the current step. */
  setTools(tools: readonly BridgeTool[]): void;
  /** True when the current step lists the OpenCode tool `name`; the permission policy allows only these (issue #8). */
  lists(name: string): boolean;
  /** Sets the handler that receives held calls, or clears it with `undefined`. One call is held at a time. */
  onCall(handler: ((call: HeldCall) => void) | undefined): void;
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
  let callHandler: ((call: HeldCall) => void) | undefined;
  let held: HeldEntry | undefined;
  const liveTransports = new Set<StreamableHTTPServerTransport>();

  const http = createServer((req, res) => {
    void handle(req, res);
  });
  // Held tool calls wait minutes on this server; Node's defaults would end them (S5).
  http.requestTimeout = BRIDGE_SERVER_TIMEOUTS.requestTimeout;
  http.headersTimeout = BRIDGE_SERVER_TIMEOUTS.headersTimeout;
  http.timeout = BRIDGE_SERVER_TIMEOUTS.timeout;
  http.keepAliveTimeout = BRIDGE_SERVER_TIMEOUTS.keepAliveTimeout;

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
    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", `http://${LOOPBACK}`).pathname;
    } catch {
      res.writeHead(400).end(); // unparsable request target
      return;
    }
    if (pathname !== MCP_PATH) {
      res.writeHead(404).end();
      return;
    }

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    liveTransports.add(transport);
    const server = new Server({ name: SERVER_NAME, version: "0.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: listed.map(listedTool) }));
    server.setRequestHandler(CallToolRequestSchema, (request) => {
      const { name, arguments: input } = request.params;
      const error = (text: string): CallToolResult => ({ content: [{ type: "text", text }], isError: true });

      const handler = callHandler;
      if (handler === undefined) return error(NO_HANDLER);
      if (!listed.some((tool) => tool.name === name)) return error(`Unknown tool: ${name}`);
      if (held !== undefined) return error(ONE_CALL_AT_A_TIME);

      // The call is held: the JSON-RPC response waits until OpenCode answers (S3).
      return new Promise<CallToolResult>((settleRequest) => {
        const controller = new AbortController();
        const entry: HeldEntry = {
          controller,
          res,
          settled: false,
          settle(result) {
            if (entry.settled) return;
            entry.settled = true;
            if (held === entry) held = undefined;
            settleRequest(result);
          },
        };
        held = entry;
        // The client went away before the result arrived: abort the hold and free the slot.
        // Listen on the response: the request emits `close` once its body is read, which already
        // happened here. `settled` is set before any response is written, so an unsettled close
        // means the connection died mid-hold.
        res.once("close", () => {
          if (entry.settled) return;
          entry.settled = true;
          if (held === entry) held = undefined;
          controller.abort();
        });
        handler({ toolName: name, input, signal: controller.signal, resolve: entry.settle });
      });
    });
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
    lists(name) {
      return listed.some((tool) => tool.name === name);
    },
    onCall(handler) {
      callHandler = handler;
    },
    async close() {
      if (closing) return;
      closing = true;
      const entry = held;
      if (entry !== undefined) {
        entry.settle({ content: [{ type: "text", text: BRIDGE_CLOSED }], isError: true });
        entry.controller.abort();
        // Let the error result reach the client before the connections drop.
        await new Promise<void>((done) => {
          if (entry.res.writableEnded || entry.res.destroyed) done();
          else {
            entry.res.once("finish", done);
            entry.res.once("close", done);
          }
        });
      }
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
    // The MCP tool schema requires `type: "object"`; a schema missing it keeps its other keys and gains the default.
    inputSchema: (tool.inputSchema.type === undefined ? { type: "object", ...tool.inputSchema } : tool.inputSchema) as Tool["inputSchema"],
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