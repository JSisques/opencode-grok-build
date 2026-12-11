import { connect as netConnect } from "node:net";
import { networkInterfaces } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { McpServer } from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  BRIDGE_SERVER_TIMEOUTS,
  startToolBridge,
  toBridgeTools,
  type HeldCall,
  type ToolBridge,
} from "./tool-bridge.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function startBridge(): Promise<ToolBridge> {
  const bridge = await startToolBridge();
  cleanups.push(() => bridge.close());
  return bridge;
}

/** The bridge's ACP config narrowed to the http variant the bridge must expose. */
function httpConfig(bridge: ToolBridge): Extract<McpServer, { type: "http" }> {
  const config = bridge.mcpServer;
  // The v1 union's stdio member carries no `type`, so narrow with `in` first.
  if (!("type" in config) || config.type !== "http") throw new Error("the bridge config is not an http MCP server");
  return config;
}

/** The bearer header the bridge config carries, as an MCP client would send it. */
function bearer(bridge: ToolBridge): string {
  const header = httpConfig(bridge).headers?.find((entry) => entry.name.toLowerCase() === "authorization");
  if (header === undefined) throw new Error("the bridge config carries no Authorization header");
  return header.value;
}

async function connectClient(bridge: ToolBridge): Promise<Client> {
  const client = new Client({ name: "tool-bridge-test", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(httpConfig(bridge).url), {
    requestInit: { headers: { authorization: bearer(bridge) } },
  });
  await client.connect(transport);
  cleanups.push(() => client.close());
  return client;
}

function lanIPv4(): string | undefined {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === "IPv4" && !address.internal) return address.address;
    }
  }
  return undefined;
}

/** True when a TCP connect to `host:port` is refused, false when something accepts it. */
function connectionRefused(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = netConnect({ host, port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(true);
    });
  });
}

/** Builds a raw HTTP request; the Authorization header is omitted when `authorization` is `undefined`. */
function rawRequest(method: string, target: string, host: string, authorization: string | undefined, body = ""): string {
  const lines = [`${method} ${target} HTTP/1.1`, `Host: ${host}`];
  if (authorization !== undefined) lines.push(`Authorization: ${authorization}`);
  if (body !== "") {
    lines.push(
      "Content-Type: application/json",
      "Accept: application/json, text/event-stream",
      `Content-Length: ${Buffer.byteLength(body)}`,
    );
  }
  return [...lines, "", body].join("\r\n");
}

/** The status line of a raw HTTP response. */
function statusLine(response: string): string {
  return response.split("\r\n")[0] ?? "";
}

/**
 * Sends one raw HTTP request on its own socket and resolves with everything received once the response
 * headers are complete. Bounded: a server that answers nothing must not hang the test.
 */
function rawExchange(port: number, request: string): Promise<string> {
  return new Promise((resolveExchange) => {
    const socket = netConnect({ host: "127.0.0.1", port });
    let received = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolveExchange(received);
    };
    const timer = setTimeout(finish, 2_000);
    socket.on("connect", () => socket.write(request));
    socket.on("data", (chunk: Buffer) => {
      received += chunk.toString("latin1");
      if (received.includes("\r\n\r\n")) setImmediate(finish);
    });
    socket.once("close", finish);
    socket.once("error", finish);
  });
}

/** The port of a bridge's http config. */
function bridgePort(bridge: ToolBridge): number {
  return Number(new URL(httpConfig(bridge).url).port);
}

describe("startToolBridge", () => {
  it("binds to 127.0.0.1 only and exposes the ACP http config (S1, S7)", async () => {
    const bridge = await startBridge();
    expect(bridge.mcpServer).toMatchObject({ type: "http", name: "opencode" });
    const url = new URL(httpConfig(bridge).url);
    expect(url.hostname).toBe("127.0.0.1");
    expect(url.pathname).toBe("/mcp");
    const port = Number(url.port);
    expect(port).toBeGreaterThan(0);

    const lan = lanIPv4();
    expect(lan, "this machine needs a non-loopback IPv4 address to prove loopback-only binding").toBeDefined();
    expect(await connectionRefused(lan!, port)).toBe(true);
  });

  it("rejects requests without the bearer secret or with a wrong one, before MCP sees them (S1)", async () => {
    const bridge = await startBridge();
    const url = httpConfig(bridge).url;

    const missing = await fetch(url, { method: "POST", body: "{}" });
    expect(missing.status).toBe(401);
    expect(await missing.text()).not.toContain("jsonrpc");

    // Same length as the real secret (32 bytes of hex), so the constant-time comparison really runs.
    const wrong = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${"0".repeat(64)}` },
      body: "{}",
    });
    expect(wrong.status).toBe(401);

    const short = await fetch(url, { method: "POST", headers: { authorization: "Bearer short" }, body: "{}" });
    expect(short.status).toBe(401);
  });

  it("gives every bridge its own secret", async () => {
    const first = await startBridge();
    const second = await startBridge();
    expect(bearer(first)).not.toBe(bearer(second));

    const cross = await fetch(httpConfig(second).url, {
      method: "POST",
      headers: { authorization: bearer(first) },
      body: "{}",
    });
    expect(cross.status).toBe(401);
  });

  it("lists exactly the tools of the last setTools call (S2)", async () => {
    const bridge = await startBridge();
    bridge.setTools([
      { name: "read", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
      // No `type` in the schema: the listed inputSchema keeps its other keys and gains `type: "object"`.
      { name: "bash", inputSchema: { properties: { command: { type: "string" } } } },
    ]);
    const client = await connectClient(bridge);

    expect((await client.listTools()).tools).toStrictEqual([
      { name: "read", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
      { name: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
    ]);

    bridge.setTools([{ name: "write", inputSchema: { type: "object" } }]);
    expect((await client.listTools()).tools).toStrictEqual([{ name: "write", inputSchema: { type: "object" } }]);
  });

  it("defaults a schema without type to object, keeping its other keys", async () => {
    const bridge = await startBridge();
    bridge.setTools([
      { name: "read", inputSchema: { properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false } },
      { name: "write", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
    ]);
    const client = await connectClient(bridge);

    expect((await client.listTools()).tools).toStrictEqual([
      {
        name: "read",
        inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
      },
      { name: "write", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
    ]);
  });

  it("lists no tools before setTools and after setTools([]) (S2)", async () => {
    const bridge = await startBridge();
    const client = await connectClient(bridge);

    expect((await client.listTools()).tools).toStrictEqual([]);
    bridge.setTools([{ name: "read", inputSchema: { type: "object" } }]);
    expect((await client.listTools()).tools).toHaveLength(1);
    bridge.setTools([]);
    expect((await client.listTools()).tools).toStrictEqual([]);
  });

  it("reports whether a tool is listed for the current step (issue #8)", async () => {
    const bridge = await startBridge();
    expect(bridge.lists("read")).toBe(false);
    bridge.setTools([{ name: "read", inputSchema: { type: "object" } }]);
    expect(bridge.lists("read")).toBe(true);
    expect(bridge.lists("write")).toBe(false);
    bridge.setTools([]);
    expect(bridge.lists("read")).toBe(false);
  });

  it("answers tools/call at once with an error while no handler is set (T1; T2 replaces it)", async () => {
    const bridge = await startBridge();
    bridge.setTools([{ name: "read", inputSchema: { type: "object" } }]);
    const client = await connectClient(bridge);

    const result = await client.callTool({ name: "read", arguments: { path: "notes.txt" } }, undefined, { timeout: 5_000 });
    expect(result.isError).toBe(true);
    expect(result.content).toStrictEqual([{ type: "text", text: "No OpenCode step is waiting for tool calls" }]);
  });

  it("stops listening after close", async () => {
    const bridge = await startBridge();
    const url = httpConfig(bridge).url;
    await bridge.close();

    await expect(fetch(url, { method: "POST", body: "{}" })).rejects.toThrow();
  });

  it("close drops open connections (S1)", async () => {
    const bridge = await startBridge();
    const port = bridgePort(bridge);
    const socket = netConnect({ host: "127.0.0.1", port });
    cleanups.push(() => {
      socket.destroy();
    });
    await new Promise((resolve) => socket.once("connect", resolve));

    // A half-sent authenticated request: the server waits for the rest of the body and answers nothing.
    const body = '{"jsonrpc": "2.0", "id": 1, "method": "tools/list"}';
    socket.write(
      `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${bearer(bridge)}\r\n` +
        "Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\n" +
        `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body.slice(0, 12)}`,
    );
    let received = "";
    socket.on("data", (chunk: Buffer) => {
      received += chunk.toString("latin1");
    });

    await bridge.close();

    const closed = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 2_000);
      socket.once("close", () => {
        clearTimeout(timer);
        resolve(true);
      });
      socket.once("error", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    expect(closed).toBe(true);
    expect(received).toBe(""); // the half-sent request was never answered
    socket.destroy();
  });

  it("401s every non-exact credential before routing (S1)", async () => {
    const bridge = await startBridge();
    const port = bridgePort(bridge);
    const host = `127.0.0.1:${port}`;
    const secret = bearer(bridge).slice("Bearer ".length);

    const credentials: Array<string | undefined> = [
      undefined, // no Authorization header
      "", // empty value
      "Bearer ", // scheme only
      `bearer ${secret}`, // the scheme must match exactly
      `BEARER ${secret}`,
      `Bearer  ${secret}`, // double space
      `Bearer ${secret.toUpperCase()}`, // wrong value (the hex secret is lowercase)
      `Bearer ${secret}0`, // longer than the real secret
      `Bearer ${secret.slice(1)}`, // shorter than the real secret
      `Basic ${secret}`, // wrong scheme
      secret, // the value without a scheme
    ];
    for (const credential of credentials) {
      const response = await rawExchange(port, rawRequest("POST", "/mcp", host, credential, "{}"));
      expect(statusLine(response), `credential ${JSON.stringify(credential)}`).toBe("HTTP/1.1 401 Unauthorized");
    }

    // Routing never sees unauthenticated requests: other methods and paths alike.
    for (const method of ["GET", "DELETE", "OPTIONS", "PUT"]) {
      const response = await rawExchange(port, rawRequest(method, "/mcp", host, undefined));
      expect(statusLine(response), `${method} /mcp`).toBe("HTTP/1.1 401 Unauthorized");
    }
    for (const target of ["/", "/MCP", "//evil/mcp", `/mcp?token=${secret}`]) {
      const response = await rawExchange(port, rawRequest("POST", target, host, undefined, "{}"));
      expect(statusLine(response), `POST ${target}`).toBe("HTTP/1.1 401 Unauthorized");
    }
  });

  it("answers 400 to a request whose target cannot be parsed, after the secret check", async () => {
    const bridge = await startBridge();
    const port = bridgePort(bridge);
    const host = `127.0.0.1:${port}`;

    // Without the secret the request is still rejected first: the secret check runs before parsing.
    const unauthenticated = await rawExchange(port, rawRequest("POST", "http://[", host, undefined, "{}"));
    expect(statusLine(unauthenticated)).toBe("HTTP/1.1 401 Unauthorized");

    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onRejection);
    try {
      const response = await rawExchange(port, rawRequest("POST", "http://[", host, bearer(bridge), "{}"));
      expect(statusLine(response)).toBe("HTTP/1.1 400 Bad Request");
      // A stray rejection would surface within the next event-loop turns.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(rejections).toStrictEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });
});

describe("held tools/call requests", () => {
  const CALL_OPTIONS = { timeout: 5_000 } as const;

  it("holds a tools/call until the handler resolves it and delivers exactly that result (S3)", async () => {
    const bridge = await startBridge();
    bridge.setTools([{ name: "read", inputSchema: { type: "object", properties: { path: { type: "string" } } } }]);
    const client = await connectClient(bridge);

    const calls: HeldCall[] = [];
    bridge.onCall((call) => calls.push(call));

    const pending = client.callTool({ name: "read", arguments: { path: "notes.txt" } }, undefined, CALL_OPTIONS);
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    const call = calls[0]!;
    expect(call.toolName).toBe("read");
    expect(call.input).toStrictEqual({ path: "notes.txt" });
    expect(call.signal.aborted).toBe(false);

    call.resolve({ content: [{ type: "text", text: "notes contents" }], isError: false });
    // Idempotent: a later resolve is ignored, the first answer stands.
    call.resolve({ content: [{ type: "text", text: "second resolve is ignored" }] });

    const result = await pending;
    expect(result.isError).toBeFalsy();
    expect(result.content).toStrictEqual([{ type: "text", text: "notes contents" }]);
  });

  it("frees the slot once the held call resolves, so the next call can be held too (S3)", async () => {
    const bridge = await startBridge();
    bridge.setTools([{ name: "read", inputSchema: { type: "object" } }]);
    const client = await connectClient(bridge);

    const calls: HeldCall[] = [];
    bridge.onCall((call) => calls.push(call));

    const first = client.callTool({ name: "read", arguments: { path: "a.txt" } }, undefined, CALL_OPTIONS);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    calls[0]!.resolve({ content: [{ type: "text", text: "first" }] });
    expect((await first).content).toStrictEqual([{ type: "text", text: "first" }]);

    const second = client.callTool({ name: "read", arguments: { path: "b.txt" } }, undefined, CALL_OPTIONS);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]!.input).toStrictEqual({ path: "b.txt" });
    calls[1]!.resolve({ content: [{ type: "text", text: "second" }] });
    expect((await second).content).toStrictEqual([{ type: "text", text: "second" }]);
  });

  it("answers a call for a tool outside the current list at once, without reaching the handler", async () => {
    const bridge = await startBridge();
    bridge.setTools([{ name: "read", inputSchema: { type: "object" } }]);
    const calls: HeldCall[] = [];
    bridge.onCall((call) => calls.push(call));
    const client = await connectClient(bridge);

    const result = await client.callTool({ name: "write", arguments: {} }, undefined, CALL_OPTIONS);
    expect(result.isError).toBe(true);
    expect(result.content).toStrictEqual([{ type: "text", text: "Unknown tool: write" }]);
    expect(calls).toStrictEqual([]);
  });

  it("answers a second concurrent call at once and leaves the held one undisturbed (S3)", async () => {
    const bridge = await startBridge();
    bridge.setTools([
      { name: "read", inputSchema: { type: "object" } },
      { name: "bash", inputSchema: { type: "object" } },
    ]);
    const client = await connectClient(bridge);

    const calls: HeldCall[] = [];
    bridge.onCall((call) => calls.push(call));

    const held = client.callTool({ name: "read", arguments: { path: "notes.txt" } }, undefined, CALL_OPTIONS);
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    const second = await client.callTool({ name: "bash", arguments: { command: "ls" } }, undefined, CALL_OPTIONS);
    expect(second.isError).toBe(true);
    expect(second.content).toStrictEqual([{ type: "text", text: "Only one tool call at a time" }]);
    expect(calls).toHaveLength(1); // the second call never reached the handler

    calls[0]!.resolve({ content: [{ type: "text", text: "first result" }] });
    expect((await held).content).toStrictEqual([{ type: "text", text: "first result" }]);
  });

  it("close resolves a held call with an error and aborts its signal before dropping connections", async () => {
    const bridge = await startBridge();
    bridge.setTools([{ name: "read", inputSchema: { type: "object" } }]);
    const client = await connectClient(bridge);

    const calls: HeldCall[] = [];
    bridge.onCall((call) => calls.push(call));
    const pending = client.callTool({ name: "read", arguments: {} }, undefined, CALL_OPTIONS);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.signal.aborted).toBe(false);

    await bridge.close();

    expect(calls[0]!.signal.aborted).toBe(true);
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.content).toStrictEqual([{ type: "text", text: "Tool bridge closed" }]);
  });

  it("a client disconnect aborts the held signal and frees the slot for a new call", async () => {
    const bridge = await startBridge();
    bridge.setTools([{ name: "read", inputSchema: { type: "object" } }]);

    const calls: HeldCall[] = [];
    bridge.onCall((call) => calls.push(call));

    // The call is held on a raw socket so the test controls the disconnect: destroying the socket is
    // exactly what a client that goes away does. The MCP client's close() is not used here because it
    // aborts the fetch without necessarily dropping the pooled connection, which the server cannot see.
    const port = bridgePort(bridge);
    const socket = netConnect({ host: "127.0.0.1", port });
    cleanups.push(() => {
      socket.destroy();
    });
    await new Promise((resolve) => socket.once("connect", resolve));
    socket.write(
      rawRequest(
        "POST",
        "/mcp",
        `127.0.0.1:${port}`,
        bearer(bridge),
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read", arguments: {} } }),
      ),
    );
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.signal.aborted).toBe(false);

    socket.destroy(); // the client goes away mid-hold
    await vi.waitFor(() => expect(calls[0]!.signal.aborted).toBe(true));

    // The slot is free: a fresh MCP client can hold a new call.
    const second = await connectClient(bridge);
    const held = second.callTool({ name: "read", arguments: {} }, undefined, CALL_OPTIONS);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]!.input).toStrictEqual({});
    calls[1]!.resolve({ content: [{ type: "text", text: "still held" }] });
    expect((await held).content).toStrictEqual([{ type: "text", text: "still held" }]);
  });

  it("applies timeout settings that never end a held call server-side (S5)", () => {
    expect(BRIDGE_SERVER_TIMEOUTS).toStrictEqual({
      requestTimeout: 0, // held calls wait minutes; Node's 300 s default would kill them
      headersTimeout: 60_000, // Node's default: bounds only the wait for the request headers
      timeout: 0, // Node's default: no socket inactivity timeout
      keepAliveTimeout: 5_000, // Node's default: idle keep-alive only
    });
  });

  it("keeps a held call pending past a short wait, then resolves it with the given result (S5)", async () => {
    const bridge = await startBridge();
    bridge.setTools([{ name: "read", inputSchema: { type: "object" } }]);
    const client = await connectClient(bridge);

    const calls: HeldCall[] = [];
    bridge.onCall((call) => calls.push(call));
    const pending = client.callTool({ name: "read", arguments: {} }, undefined, CALL_OPTIONS);
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(calls[0]!.signal.aborted).toBe(false); // nothing server-side ended the hold

    calls[0]!.resolve({ content: [{ type: "text", text: "after the wait" }], isError: false });
    const result = await pending;
    expect(result.content).toStrictEqual([{ type: "text", text: "after the wait" }]);
  });
});

describe("toBridgeTools", () => {
  it("keeps function tools and drops provider-defined tools (S2)", () => {
    const tools = toBridgeTools([
      { type: "function", name: "read", description: "Read a file", inputSchema: { type: "object" } },
      { type: "provider", id: "openai.web_search_preview", name: "web_search", args: {} },
      { type: "function", name: "bash", inputSchema: { type: "object" } },
    ]);
    expect(tools).toStrictEqual([
      { name: "read", description: "Read a file", inputSchema: { type: "object" } },
      { name: "bash", inputSchema: { type: "object" } },
    ]);
  });

  it("maps an absent tool list to no tools", () => {
    expect(toBridgeTools(undefined)).toStrictEqual([]);
  });
});