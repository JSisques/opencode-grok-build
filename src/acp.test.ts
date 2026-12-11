import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_PROFILE, type AcpAgent, AcpSessions, connectAgent } from "./acp.js";
import { SessionProcesses } from "./process.js";
import { type BridgeTool, type HeldCall, startToolBridge, type ToolBridge } from "./tool-bridge.js";

/** True once nothing accepts connections on the bridge's port. */
async function bridgeClosed(bridge: ToolBridge): Promise<boolean> {
  if (!("url" in bridge.mcpServer)) throw new Error("expected an http MCP server");
  return fetch(bridge.mcpServer.url, { method: "POST" }).then(
    () => false,
    () => true,
  );
}

const FAKE_ACP_GROK = fileURLToPath(new URL("./testing/fake-acp-grok.mjs", import.meta.url));
const SECRET = "bridge-secret-123";
const MCP_SERVERS = [
  { type: "http" as const, name: "opencode", url: "http://127.0.0.1:1/mcp", headers: [{ name: "Authorization", value: `Bearer ${SECRET}` }] },
];

interface Call {
  pid: number;
  method: string;
  params: Record<string, any>;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function setup(env: Record<string, string> = {}, bridges?: ToolBridge[], tools: BridgeTool[] = []) {
  const dir = mkdtempSync(path.join(tmpdir(), "grok-acp-"));
  const logFile = path.join(dir, "calls.jsonl");
  // With `bridges`, every process gets its own tool bridge, recorded in start order.
  const startBridge =
    bridges === undefined
      ? undefined
      : async () => {
          const bridge = await startToolBridge();
          bridge.setTools(tools);
          bridges.push(bridge);
          return bridge;
        };
  const processes = new SessionProcesses<AcpAgent>({
    command: "grok",
    idleTimeoutMs: 60_000,
    startupTimeoutMs: 10_000,
    ready: (grok) => connectAgent(grok, startBridge === undefined ? {} : { startBridge }),
    launch: () => ({ file: process.execPath, args: [FAKE_ACP_GROK] }),
    env: { ...process.env, FAKE_GROK_LOG: logFile, ...env },
  });
  const logs: string[] = [];
  const sessions = new AcpSessions(processes, (message) => logs.push(message));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  cleanups.push(() => processes.stopAll());
  const calls = (method?: string): Call[] => {
    if (!existsSync(logFile)) return [];
    const all = readFileSync(logFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Call);
    return method === undefined ? all : all.filter((call) => call.method === method);
  };
  return { dir, processes, sessions, logs, calls };
}

describe("AcpSessions", () => {
  it("initializes through the ACP SDK and opens a session with the OpenCode-only tool profile", async () => {
    const { dir, sessions, calls } = setup();
    const turn = await sessions.open("ses_1", { cwd: dir, mcpServers: MCP_SERVERS });
    turn.release();

    const [initialize] = calls("initialize");
    expect(initialize?.params.protocolVersion).toBe(1);
    expect(initialize?.params.clientInfo?.name).toBe("opencode-grok-build");

    const created = calls("session/new");
    expect(created).toHaveLength(1);
    const params = created[0]!.params;
    expect(params.cwd).toBe(dir);
    expect(params.mcpServers).toEqual(MCP_SERVERS);
    expect(params._meta.agentProfile).toEqual(AGENT_PROFILE);
    expect(params._meta.agentProfile).toMatchObject({ tools: ["mcp__opencode__*"], agentsMd: false });
    expect(params._meta).not.toHaveProperty("yoloMode");
    expect(params._meta).not.toHaveProperty("autoMode");
    expect(turn.sessionId).toBe(`fake-${created[0]!.pid}-1`);
  });

  it("applies the selected model and reasoning effort with session/set_config_option, only when they change", async () => {
    const { dir, sessions, calls } = setup();
    (await sessions.open("ses_1", { cwd: dir, model: "grok-5", effort: "low" })).release();
    (await sessions.open("ses_1", { cwd: dir, model: "grok-5", effort: "low" })).release();
    const turn = await sessions.open("ses_1", { cwd: dir, model: "grok-5", effort: "medium" });
    turn.release();

    expect(calls("session/set_config_option").map((call) => call.params)).toEqual([
      { sessionId: turn.sessionId, configId: "model", value: "grok-5" },
      { sessionId: turn.sessionId, configId: "reasoning_effort", value: "low" },
      { sessionId: turn.sessionId, configId: "reasoning_effort", value: "medium" },
    ]);
  });

  it("does not set options that already have the requested value", async () => {
    const { dir, sessions, calls } = setup();
    (await sessions.open("ses_1", { cwd: dir, model: "grok-4.7", effort: "high" })).release();
    expect(calls("session/set_config_option")).toEqual([]);
  });

  it("reuses the session for a later turn, including concurrent first turns", async () => {
    const { dir, sessions, calls } = setup();
    const [first, second] = await Promise.all([sessions.open("ses_1", { cwd: dir }), sessions.open("ses_1", { cwd: dir })]);
    first.release();
    second.release();
    const third = await sessions.open("ses_1", { cwd: dir });
    third.release();

    expect(calls("initialize")).toHaveLength(1);
    expect(calls("session/new")).toHaveLength(1);
    expect(new Set([first.sessionId, second.sessionId, third.sessionId]).size).toBe(1);
  });

  it("resumes the session with session/load after the grok process restarts", async () => {
    const { dir, sessions, calls } = setup();
    const first = await sessions.open("ses_1", { cwd: dir, mcpServers: MCP_SERVERS, model: "grok-5" });
    first.release();
    await first.process.stop("idle");

    const second = await sessions.open("ses_1", { cwd: dir, mcpServers: MCP_SERVERS, model: "grok-5" });
    second.release();

    expect(second.process.pid).not.toBe(first.process.pid);
    expect(second.sessionId).toBe(first.sessionId);
    expect(calls("session/new")).toHaveLength(1);
    const loads = calls("session/load");
    expect(loads).toHaveLength(1);
    expect(loads[0]!.params).toMatchObject({ sessionId: first.sessionId, cwd: dir, mcpServers: MCP_SERVERS });
    expect(loads[0]!.params._meta.agentProfile).toEqual(AGENT_PROFILE);
  });

  it("opens a new session when session/load fails", async () => {
    const { dir, sessions, calls } = setup({ FAKE_GROK_LOAD: "fail" });
    const first = await sessions.open("ses_1", { cwd: dir });
    first.release();
    await first.process.stop("idle");

    const second = await sessions.open("ses_1", { cwd: dir });
    second.release();

    expect(calls("session/load")).toHaveLength(1);
    expect(calls("session/new")).toHaveLength(2);
    expect(second.sessionId).not.toBe(first.sessionId);
  });

  it("forgets a deleted session: a later turn opens a new one", async () => {
    const { dir, sessions, calls } = setup();
    const first = await sessions.open("ses_1", { cwd: dir });
    first.release();
    await sessions.stop("ses_1");

    (await sessions.open("ses_1", { cwd: dir })).release();

    expect(calls("session/load")).toEqual([]);
    expect(calls("session/new")).toHaveLength(2);
  });

  it("reports a failed initialize to the turn", async () => {
    const { dir, sessions, calls } = setup({ FAKE_GROK_INIT: "fail" });
    await expect(sessions.open("ses_1", { cwd: dir })).rejects.toThrow("initialize failed");
    expect(calls("initialize")).toHaveLength(1);
    expect(calls("session/new")).toEqual([]);
  });

  it("does not cache a failed session/new: the next turn opens the session on the same process", async () => {
    const { dir, sessions, calls } = setup({ FAKE_GROK_NEW: "fail-once" });
    await expect(sessions.open("ses_1", { cwd: dir })).rejects.toThrow("session/new failed");

    const turn = await sessions.open("ses_1", { cwd: dir });
    turn.release();

    expect(calls("initialize")).toHaveLength(1);
    expect(calls("session/new")).toHaveLength(2);
    expect(turn.sessionId).toBe(`fake-${turn.process.pid}-1`);
  });

  it("reports a failed session/set_config_option and keeps the session for the next turn", async () => {
    const { dir, sessions, calls } = setup({ FAKE_GROK_CONFIG: "fail" });
    await expect(sessions.open("ses_1", { cwd: dir, model: "grok-5" })).rejects.toThrow("set_config_option failed");

    const turn = await sessions.open("ses_1", { cwd: dir });
    turn.release();

    expect(calls("session/set_config_option")).toHaveLength(1);
    expect(calls("session/new")).toHaveLength(1);
    expect(turn.sessionId).toBe(`fake-${turn.process.pid}-1`);
  });

  it("opens a new session after a restart when the agent does not advertise loadSession", async () => {
    const { dir, sessions, calls } = setup({ FAKE_GROK_LOAD_SESSION: "off" });
    const first = await sessions.open("ses_1", { cwd: dir });
    first.release();
    await first.process.stop("idle");

    const second = await sessions.open("ses_1", { cwd: dir });
    second.release();

    expect(calls("session/load")).toEqual([]);
    expect(calls("session/new")).toHaveLength(2);
    expect(second.sessionId).not.toBe(first.sessionId);
  });

  it("rejects permission requests with the reject_once option", async () => {
    const { dir, sessions, calls } = setup({ FAKE_GROK_PERMISSION: "with-reject" });
    (await sessions.open("ses_1", { cwd: dir })).release();
    expect(calls("permission-outcome").map((call) => call.params)).toEqual([
      { outcome: { outcome: "selected", optionId: "reject-once" } },
    ]);
  });

  it("cancels permission requests that offer no reject option, never allowing them", async () => {
    const { dir, sessions, calls } = setup({ FAKE_GROK_PERMISSION: "no-reject" });
    (await sessions.open("ses_1", { cwd: dir })).release();
    expect(calls("permission-outcome").map((call) => call.params)).toEqual([{ outcome: { outcome: "cancelled" } }]);
  });

  it("logs session IDs without credentials or request payloads", async () => {
    const { dir, sessions, logs } = setup();
    const first = await sessions.open("ses_1", { cwd: dir, mcpServers: MCP_SERVERS, model: "grok-5" });
    first.release();
    await first.process.stop("idle");
    (await sessions.open("ses_1", { cwd: dir, mcpServers: MCP_SERVERS })).release();

    expect(logs.some((line) => line.includes(first.sessionId) && line.includes("ses_1"))).toBe(true);
    expect(logs.length).toBeGreaterThanOrEqual(2);
    for (const line of logs) {
      expect(line).not.toContain(SECRET);
      expect(line).not.toContain("mcp__opencode__");
      expect(line).not.toContain(dir);
    }
  });
});

describe("tool bridge per grok process (S1)", () => {
  it("passes the process's bridge first in session/new mcpServers, before any other server", async () => {
    const bridges: ToolBridge[] = [];
    const { dir, sessions, calls } = setup({}, bridges);
    const turn = await sessions.open("ses_1", { cwd: dir, mcpServers: MCP_SERVERS });
    turn.release();

    expect(bridges).toHaveLength(1);
    expect(turn.agent.bridge).toBe(bridges[0]);
    const servers = calls("session/new")[0]!.params.mcpServers;
    expect(servers).toEqual([bridges[0]!.mcpServer, ...MCP_SERVERS]);
    expect(servers[0]).toMatchObject({ type: "http", name: "opencode", url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/) });
    expect(servers[0].headers).toEqual([{ name: "Authorization", value: expect.stringMatching(/^Bearer [0-9a-f]{64}$/) }]);
  });

  it("gives a restarted process a new bridge with a new secret, passes it in session/load, and closes the old one", async () => {
    const bridges: ToolBridge[] = [];
    const { dir, sessions, calls } = setup({}, bridges);
    const first = await sessions.open("ses_1", { cwd: dir });
    first.release();
    await first.process.stop("idle");
    await vi.waitFor(async () => expect(await bridgeClosed(bridges[0]!)).toBe(true));

    const second = await sessions.open("ses_1", { cwd: dir });
    second.release();

    expect(bridges).toHaveLength(2);
    expect(bridges[1]!.mcpServer).not.toEqual(bridges[0]!.mcpServer);
    expect(calls("session/load")[0]!.params.mcpServers).toEqual([bridges[1]!.mcpServer]);
  });

  it("answers a held call with an error when the process stops", async () => {
    const bridges: ToolBridge[] = [];
    const { dir, sessions } = setup({}, bridges);
    const turn = await sessions.open("ses_1", { cwd: dir });
    turn.release();
    const bridge = turn.agent.bridge!;
    bridge.setTools([{ name: "read", inputSchema: { type: "object" } }]);
    const held: HeldCall[] = [];
    bridge.onCall((call) => held.push(call));

    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
    if (!("url" in bridge.mcpServer)) throw new Error("expected an http MCP server");
    const client = new Client({ name: "probe", version: "0.0.0" });
    const headers = Object.fromEntries(bridge.mcpServer.headers.map(({ name, value }) => [name, value]));
    await client.connect(new StreamableHTTPClientTransport(new URL(bridge.mcpServer.url), { requestInit: { headers } }));
    cleanups.push(() => client.close());
    const pending = client.callTool({ name: "read", arguments: {} });
    await vi.waitFor(() => expect(held).toHaveLength(1));

    await turn.process.stop("deleted");

    await expect(pending).resolves.toMatchObject({ isError: true, content: [{ type: "text", text: "Tool bridge closed" }] });
    expect(held[0]!.signal.aborted).toBe(true);
  });

  it("allows a listed bridge tool call's permission request once (issue #8)", async () => {
    const { dir, sessions, calls } = setup({ FAKE_GROK_PERMISSION: "bridge-tool" }, [], [{ name: "read", inputSchema: { type: "object" } }]);
    (await sessions.open("ses_1", { cwd: dir })).release();
    expect(calls("permission-outcome").map((call) => call.params)).toEqual([{ outcome: { outcome: "selected", optionId: "allow-once" } }]);
  });

  it("denies a bridge tool call the bridge does not list for the step (issue #8)", async () => {
    const { dir, sessions, calls } = setup({ FAKE_GROK_PERMISSION: "bridge-tool" }, [], [{ name: "write", inputSchema: { type: "object" } }]);
    (await sessions.open("ses_1", { cwd: dir })).release();
    expect(calls("permission-outcome").map((call) => call.params)).toEqual([{ outcome: { outcome: "selected", optionId: "reject-once" } }]);
  });

  it("allows a non-bridge tool call nothing, even when the process has a bridge (issue #8)", async () => {
    const { dir, sessions, calls } = setup({ FAKE_GROK_PERMISSION: "with-reject" }, []);
    (await sessions.open("ses_1", { cwd: dir })).release();
    expect(calls("permission-outcome").map((call) => call.params)).toEqual([{ outcome: { outcome: "selected", optionId: "reject-once" } }]);
  });

  it("denies a bridge tool call's permission request when the process has no bridge (issue #8)", async () => {
    const { dir, sessions, calls } = setup({ FAKE_GROK_PERMISSION: "bridge-tool" });
    (await sessions.open("ses_1", { cwd: dir })).release();
    expect(calls("permission-outcome").map((call) => call.params)).toEqual([{ outcome: { outcome: "selected", optionId: "reject-once" } }]);
  });

  it("closes the bridge when initialize fails", async () => {
    const bridges: ToolBridge[] = [];
    const { dir, sessions } = setup({ FAKE_GROK_INIT: "fail" }, bridges);
    await expect(sessions.open("ses_1", { cwd: dir })).rejects.toThrow("initialize failed");

    expect(bridges).toHaveLength(1);
    expect(await bridgeClosed(bridges[0]!)).toBe(true);
  });
});

describe("fake ACP agent in tool mode (S6)", () => {
  it("announces a use_tool call, then lists and calls the bridge tool passed in session/new, and reports its result", async () => {
    const bridge = await startToolBridge();
    cleanups.push(() => bridge.close());
    bridge.setTools([{ name: "read", inputSchema: { type: "object", properties: { path: { type: "string" } } } }]);
    const { dir, sessions, calls } = setup({ FAKE_GROK_PROMPT: "tool", FAKE_GROK_TOOL: "read", FAKE_GROK_TOOL_INPUT: '{"path":"a.txt"}' });
    const turn = await sessions.open("ses_1", { cwd: dir, mcpServers: [bridge.mcpServer] });
    cleanups.push(() => turn.release());

    const updates: SessionUpdate[] = [];
    turn.agent.updates.add((notification) => updates.push(notification.update));
    const held: HeldCall[] = [];
    bridge.onCall((call) => held.push(call));

    const prompt = turn.agent.connection.agent.request("session/prompt", {
      sessionId: turn.sessionId,
      prompt: [{ type: "text", text: "read a.txt" }],
    });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    // The ACP tool_call arrived before the MCP call (spike step 3).
    expect(updates[0]).toMatchObject({
      sessionUpdate: "tool_call",
      toolCallId: "use-1",
      rawInput: { tool_name: "opencode__read", tool_input: { path: "a.txt" } },
    });
    expect(held[0]).toMatchObject({ toolName: "read", input: { path: "a.txt" } });
    expect(calls("mcp-tools").map((call) => call.params)).toEqual([["read"]]);

    held[0]!.resolve({ content: [{ type: "text", text: "A" }] });
    await expect(prompt).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(updates).toContainEqual(expect.objectContaining({ sessionUpdate: "tool_call_update", toolCallId: "use-1", status: "completed" }));
    expect(updates.at(-1)).toMatchObject({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Tool said: A" } });
  });

  it("answers cancelled when the client cancels while the bridge holds the call", async () => {
    const bridge = await startToolBridge();
    cleanups.push(() => bridge.close());
    bridge.setTools([{ name: "read", inputSchema: { type: "object" } }]);
    const { dir, sessions } = setup({ FAKE_GROK_PROMPT: "tool" });
    const turn = await sessions.open("ses_1", { cwd: dir, mcpServers: [bridge.mcpServer] });
    cleanups.push(() => turn.release());
    const held: HeldCall[] = [];
    bridge.onCall((call) => held.push(call));

    const prompt = turn.agent.connection.agent.request("session/prompt", { sessionId: turn.sessionId, prompt: [{ type: "text", text: "go" }] });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    await turn.agent.connection.agent.notify("session/cancel", { sessionId: turn.sessionId });

    await expect(prompt).resolves.toMatchObject({ stopReason: "cancelled" });
    await vi.waitFor(() => expect(held[0]!.signal.aborted).toBe(true));
  });
});
