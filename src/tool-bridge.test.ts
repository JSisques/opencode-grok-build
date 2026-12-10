import { connect as netConnect } from "node:net";
import { networkInterfaces } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import type { McpServer } from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startToolBridge, toBridgeTools, type ToolBridge } from "./tool-bridge.js";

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
      // No `type` in the schema: the listed inputSchema defaults to `{ type: "object" }`.
      { name: "bash", inputSchema: { properties: { command: { type: "string" } } } },
    ]);
    const client = await connectClient(bridge);

    expect((await client.listTools()).tools).toStrictEqual([
      { name: "read", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
      { name: "bash", inputSchema: { type: "object" } },
    ]);

    bridge.setTools([{ name: "write", inputSchema: { type: "object" } }]);
    expect((await client.listTools()).tools).toStrictEqual([{ name: "write", inputSchema: { type: "object" } }]);
  });

  it("answers tools/call with an error result until held calls land (T1; T2 replaces it)", async () => {
    const bridge = await startBridge();
    bridge.setTools([{ name: "read", inputSchema: { type: "object" } }]);
    const client = await connectClient(bridge);

    const result = await client.callTool({ name: "read", arguments: { path: "notes.txt" } });
    expect(result.isError).toBe(true);
    expect(result.content).toStrictEqual([{ type: "text", text: "not implemented yet" }]);
  });

  it("stops listening after close", async () => {
    const bridge = await startBridge();
    const url = httpConfig(bridge).url;
    await bridge.close();

    await expect(fetch(url, { method: "POST", body: "{}" })).rejects.toThrow();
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