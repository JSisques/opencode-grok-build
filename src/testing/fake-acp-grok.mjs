// Test-only ACP agent that stands in for `grok agent --no-leader stdio`, built with the ACP SDK.
// Every request is appended as one JSON line ({ pid, method, params }) to the file in FAKE_GROK_LOG.
// Failure switches:
// - FAKE_GROK_LOAD=fail makes `session/load` fail, as when Grok no longer has the session;
// - FAKE_GROK_INIT=fail makes `initialize` fail;
// - FAKE_GROK_NEW=fail-once makes the first `session/new` of each process fail;
// - FAKE_GROK_CONFIG=fail makes `session/set_config_option` fail;
// - FAKE_GROK_LOAD_SESSION=off stops advertising the `loadSession` capability.
// FAKE_GROK_PERMISSION=with-reject|no-reject sends `session/request_permission` for a built-in `shell` call during
// `session/new` (with or without a `reject_once` option) and records the client's answer as method "permission-outcome";
// FAKE_GROK_PERMISSION=bridge-tool sends the request Grok Build sends before a bridge `use_tool` call (spike step 4).
// `initialize` reports FAKE_GROK_MODELS (comma-separated model IDs, default "grok-4.7") in `_meta.modelState`;
// FAKE_GROK_MODELS_UPDATE (same format) is sent as an `_x.ai/models/update` notification after `session/new`.
// `session/prompt` switches (FAKE_GROK_PROMPT):
// - "fail" answers with a JSON-RPC error, like a Grok Build plan limit;
// - "hang" stays pending until the client sends `session/cancel`, then answers `cancelled`;
// - "chunk-then-hang" sends one text chunk and then hangs like "hang";
// - "cancel-late": the first prompt hangs until `session/cancel`, then waits 200 ms, sends a "late" chunk and answers
//   `cancelled`; every later prompt waits 500 ms, sends a "fresh" chunk and answers `end_turn`;
// - "ignore-cancel": the first prompt never ends, even after `session/cancel`; later prompts, and every prompt
//   after `session/load`, answer `end_turn`;
// - "tool" acts like Grok using an OpenCode tool through the bridge (ADR 0001, spike step 3): it connects to the
//   `opencode` MCP server passed in `session/new`/`session/load`, records `tools/list` names as "mcp-tools", then
//   FAKE_GROK_TOOL_COUNT times (default 1) sends an ACP `tool_call` for `use_tool` (IDs `use-1`, `use-2`, ...),
//   calls FAKE_GROK_TOOL (default "read") with FAKE_GROK_TOOL_INPUT (JSON, default {}), records the result as
//   "mcp-result", sends a `tool_call_update` and a "Tool said: <text>" chunk, and answers `end_turn`.
//   `session/cancel` aborts a held call, records "mcp-cancelled" and answers `cancelled`;
// - unset: replays FAKE_GROK_FIXTURE (a recorded turn JSON: { notifications: [{ sessionId, update }], result })
//   as `session/update` notifications and answers with its `result`. With a fixture, `session/new` adopts the
//   session ID of the first recorded notification so the replayed updates match the turn.
import { appendFileSync, readFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { agent, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";

const state = { model: "grok-4.7", effort: "high" };
let sessions = 0;
let newCalls = 0;
let prompts = 0;
// Set by `session/load`: the session resumed in a restarted process.
let loaded = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PERMISSION_OPTIONS = {
  "with-reject": [
    { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
    { optionId: "always-allow", name: "Always allow", kind: "allow_always" },
    { optionId: "reject-once", name: "Reject", kind: "reject_once" },
  ],
  "no-reject": [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
};
PERMISSION_OPTIONS["bridge-tool"] = PERMISSION_OPTIONS["with-reject"];

function permissionToolCall(mode) {
  if (mode !== "bridge-tool") return { toolCallId: "call-1", title: "shell" };
  return {
    toolCallId: "call-1",
    title: "opencode__read",
    rawInput: { variant: "UseTool", tool_name: "opencode__read", tool_input: { path: "a.txt" } },
  };
}

function record(method, params) {
  if (process.env.FAKE_GROK_LOG) {
    appendFileSync(process.env.FAKE_GROK_LOG, `${JSON.stringify({ pid: process.pid, method, params })}\n`);
  }
}

// Same shape as Grok Build's `modelState` (ADR 0001, spike step 1).
function modelState(ids) {
  const availableModels = ids.split(",").map((modelId) => ({
    modelId,
    name: `Model ${modelId}`,
    _meta: { totalContextTokens: 256000, supportsReasoningEffort: true, reasoningEfforts: [{ id: "high", value: "high" }] },
  }));
  return { currentModelId: availableModels[0]?.modelId, availableModels };
}

function configOptions() {
  return [
    {
      id: "model",
      name: "Model",
      type: "select",
      currentValue: state.model,
      options: [
        { value: "grok-4.7", name: "Grok 4.7" },
        { value: "grok-5", name: "Grok 5" },
      ],
    },
    {
      id: "reasoning_effort",
      name: "Reasoning effort",
      type: "select",
      currentValue: state.effort,
      options: ["xhigh", "high", "medium", "low"].map((value) => ({ value, name: value })),
    },
  ];
}

// Read at session/new and session/prompt time, so a fixture written after startup is still picked up.
function readFixture() {
  if (!process.env.FAKE_GROK_FIXTURE) return undefined;
  return JSON.parse(readFileSync(process.env.FAKE_GROK_FIXTURE, "utf8"));
}

// Hang mode: the pending `session/prompt` resolves when the client sends `session/cancel`.
let cancelWaiter;
// Session ID → the `mcpServers` the client passed, for "tool" mode.
const mcpServersBySession = new Map();

// Grok's documented MCP tool timeout default (ADR 0001, spike step 3): 6000 s.
const GROK_TOOL_TIMEOUT_MS = 6_000_000;

async function useTools(sessionId, client) {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const server = (mcpServersBySession.get(sessionId) ?? []).find((candidate) => candidate.name === "opencode");
  if (!server) throw new RequestError(-32603, "no opencode MCP server");
  const headers = Object.fromEntries((server.headers ?? []).map(({ name, value }) => [name, value]));
  const mcp = new Client({ name: "fake-grok", version: "0.0.0" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }));
  const aborter = new AbortController();
  cancelWaiter = () => aborter.abort();
  try {
    record("mcp-tools", (await mcp.listTools()).tools.map((tool) => tool.name));
    const name = process.env.FAKE_GROK_TOOL ?? "read";
    const input = JSON.parse(process.env.FAKE_GROK_TOOL_INPUT ?? "{}");
    const count = Number(process.env.FAKE_GROK_TOOL_COUNT ?? "1");
    for (let index = 1; index <= count; index++) {
      const toolCallId = `use-${index}`;
      await client.notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId,
          title: "use_tool",
          status: "pending",
          rawInput: { variant: "UseTool", tool_name: `opencode__${name}`, tool_input: input },
        },
      });
      let result;
      try {
        result = await mcp.callTool({ name, arguments: input }, undefined, { timeout: GROK_TOOL_TIMEOUT_MS, signal: aborter.signal });
      } catch (error) {
        if (aborter.signal.aborted) {
          record("mcp-cancelled", { toolCallId });
          return { stopReason: "cancelled" };
        }
        throw error;
      }
      record("mcp-result", result);
      await client.notify("session/update", {
        sessionId,
        update: { sessionUpdate: "tool_call_update", toolCallId, status: result.isError ? "failed" : "completed" },
      });
      const text = result.content?.find((part) => part.type === "text")?.text ?? "";
      await client.notify("session/update", {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Tool said: ${text}` } },
      });
    }
    return { stopReason: "end_turn" };
  } finally {
    cancelWaiter = undefined;
    await mcp.close().catch(() => {});
  }
}

agent({ name: "fake-grok" })
  .onRequest("initialize", ({ params }) => {
    record("initialize", params);
    if (process.env.FAKE_GROK_INIT === "fail") throw new RequestError(-32603, "initialize failed");
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: { loadSession: process.env.FAKE_GROK_LOAD_SESSION !== "off" },
      _meta: { modelState: modelState(process.env.FAKE_GROK_MODELS ?? "grok-4.7") },
    };
  })
  .onRequest("session/new", async ({ params, client }) => {
    record("session/new", params);
    newCalls += 1;
    if (process.env.FAKE_GROK_NEW === "fail-once" && newCalls === 1) throw new RequestError(-32603, "session/new failed");
    sessions += 1;
    // With a fixture, the session ID matches the recorded notifications so the replay fits the turn.
    const sessionId = readFixture()?.notifications?.[0]?.sessionId ?? `fake-${process.pid}-${sessions}`;
    const options = PERMISSION_OPTIONS[process.env.FAKE_GROK_PERMISSION ?? ""];
    if (options) {
      const response = await client.request("session/request_permission", {
        sessionId,
        toolCall: permissionToolCall(process.env.FAKE_GROK_PERMISSION),
        options,
      });
      record("permission-outcome", response);
    }
    if (process.env.FAKE_GROK_MODELS_UPDATE) {
      await client.notify("_x.ai/models/update", modelState(process.env.FAKE_GROK_MODELS_UPDATE));
    }
    mcpServersBySession.set(sessionId, params.mcpServers);
    return { sessionId, configOptions: configOptions() };
  })
  .onRequest("session/load", ({ params }) => {
    record("session/load", params);
    loaded = true;
    if (process.env.FAKE_GROK_LOAD === "fail") throw new RequestError(-32603, "session not found");
    mcpServersBySession.set(params.sessionId, params.mcpServers);
    return { configOptions: configOptions() };
  })
  .onRequest("session/set_config_option", ({ params }) => {
    record("session/set_config_option", params);
    if (process.env.FAKE_GROK_CONFIG === "fail") throw new RequestError(-32603, "set_config_option failed");
    if (params.configId === "model") state.model = params.value;
    if (params.configId === "reasoning_effort") state.effort = params.value;
    return { configOptions: configOptions() };
  })
  .onRequest("session/prompt", async ({ params, client }) => {
    record("session/prompt", params);
    prompts += 1;
    const mode = process.env.FAKE_GROK_PROMPT ?? "";
    const chunk = (text) =>
      client.notify("session/update", {
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      });
    if (mode === "cancel-late") {
      if (prompts > 1) {
        await sleep(500);
        await chunk("fresh");
        return { stopReason: "end_turn" };
      }
      await new Promise((resolve) => { cancelWaiter = resolve; });
      cancelWaiter = undefined;
      await sleep(200);
      await chunk("late");
      return { stopReason: "cancelled" };
    }
    if (mode === "ignore-cancel") {
      if (prompts > 1 || loaded) return { stopReason: "end_turn" };
      return new Promise(() => {});
    }
    if (mode === "fail") {
      throw new RequestError(-32000, "You've reached your plan's usage limit. Try again later or upgrade your plan.");
    }
    if (mode === "chunk-then-hang") {
      await client.notify("session/update", {
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" }, messageId: "m1" },
      });
      await new Promise((resolve) => { cancelWaiter = resolve; });
      cancelWaiter = undefined;
      return { stopReason: "cancelled" };
    }
    if (mode === "tool") return useTools(params.sessionId, client);
    if (mode === "hang") {
      await new Promise((resolve) => { cancelWaiter = resolve; });
      cancelWaiter = undefined;
      return { stopReason: "cancelled" };
    }
    const fixture = readFixture();
    if (fixture) {
      for (const { sessionId, update } of fixture.notifications ?? []) {
        await client.notify("session/update", { sessionId, update });
      }
      return fixture.result;
    }
    return { stopReason: "end_turn" };
  })
  .onNotification("session/cancel", ({ params }) => {
    record("session/cancel", params);
    cancelWaiter?.();
  })
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
