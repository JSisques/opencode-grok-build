// Regression tests from the independent verifier of issue #7 (odd/tasks/tool-bridge.md, L8): a stub Grok
// session with a real tool bridge and a real MCP client, so the test controls the order of ACP updates,
// MCP calls and prompt results.
import { afterEach, describe, expect, it } from "vitest";
import type { LanguageModelV3CallOptions, LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { AcpStepRunner } from "./step-runner.js";
import { startToolBridge, type ToolBridge } from "./tool-bridge.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const TOOLS: LanguageModelV3CallOptions["tools"] = [{ type: "function", name: "read", inputSchema: { type: "object" } }];
const USER: LanguageModelV3Prompt = [{ role: "user", content: [{ type: "text", text: "hi" }] }];
const CALL_OPTIONS = { timeout: 600_000 } as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** A stub Grok session with a real bridge; the test drives updates and the prompt result. */
async function harness() {
  const bridge = await startToolBridge();
  cleanups.push(() => bridge.close());
  const updates = new Set<(notification: any) => void>();
  const prompts: Array<ReturnType<typeof deferred<any>>> = [];
  const notifies: string[] = [];
  const processSignal = new AbortController();
  const connectionSignal = new AbortController();
  let releases = 0;
  const agent: any = {
    connection: {
      signal: connectionSignal.signal,
      agent: {
        request: () => {
          const prompt = deferred<any>();
          prompts.push(prompt);
          return prompt.promise;
        },
        notify: async (method: string) => {
          notifies.push(method);
        },
      },
    },
    info: {},
    updates,
    bridge,
  };
  const sessions: any = {
    open: async () => ({ sessionId: "g1", agent, process: {}, signal: processSignal.signal, release: () => { releases++; } }),
  };
  const runner = new AcpStepRunner(sessions, async () => ({ sessionID: "ses", cwd: "." }));
  const emit = (update: any) => {
    for (const listener of updates) listener({ sessionId: "g1", update });
  };
  const toolCall = (id: string) =>
    emit({ sessionUpdate: "tool_call", toolCallId: id, title: "use_tool", rawInput: { tool_name: "opencode__read" } });
  return { bridge, runner, prompts, notifies, toolCall, releases: () => releases, processSignal };
}

async function mcp(bridge: ToolBridge): Promise<Client> {
  const config: any = bridge.mcpServer;
  const client = new Client({ name: "probe", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: { authorization: config.headers[0].value } } }));
  cleanups.push(() => client.close());
  return client;
}

async function readAll(stream: ReadableStream<LanguageModelV3StreamPart>) {
  const parts: LanguageModelV3StreamPart[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return parts;
    parts.push(value);
  }
}

const tick = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

describe("verifier probes (issue #7)", () => {
  it("P1 answers an MCP call that arrived before its ACP tool_call when the consumer cancels the step", async () => {
    const h = await harness();
    const { stream } = await h.runner.stream("m", { prompt: USER, tools: TOOLS });
    const reader = stream.getReader();
    await reader.read(); // stream-start
    const client = await mcp(h.bridge);
    let answered: CallToolResult | undefined;
    void client
      .callTool({ name: "read", arguments: {} }, undefined, CALL_OPTIONS)
      .then((result) => { answered = result as CallToolResult; })
      .catch(() => {});
    await tick(200);
    await reader.cancel();
    await tick(200);
    expect(answered?.isError).toBe(true);
    // The session stays leased until Grok ends the cancelled prompt (issue #9).
    expect(h.releases()).toBe(0);
    h.prompts[0]!.resolve({ stopReason: "cancelled" });
    await tick(50);
    expect(h.releases()).toBe(1);
  });

  it("P2 a later turn can use the bridge after a turn ended with an unmatched held call", async () => {
    const h = await harness();
    const first = await h.runner.stream("m", { prompt: USER, tools: TOOLS });
    const reader = first.stream.getReader();
    await reader.read();
    const client = await mcp(h.bridge);
    void client.callTool({ name: "read", arguments: {} }, undefined, CALL_OPTIONS).catch(() => {});
    await tick(200);
    h.prompts[0]!.resolve({ stopReason: "end_turn" }); // the prompt ends without the ACP tool_call
    await tick(50);
    const second = await h.runner.stream("m", { prompt: USER, tools: TOOLS });
    void readAll(second.stream);
    await tick(50);
    const client2 = await mcp(h.bridge);
    const pending = client2.callTool({ name: "read", arguments: {} }, undefined, CALL_OPTIONS);
    pending.catch(() => {});
    const raced = await Promise.race([pending, tick(300).then(() => "held")]);
    expect(raced).toBe("held"); // held for the new turn, not refused as a second call
  });

  it("P3 after abandon, a late MCP call before its ACP tool_call is still answered", async () => {
    const h = await harness();
    const client = await mcp(h.bridge);
    const s1 = await h.runner.stream("m", { prompt: USER, tools: TOOLS });
    const p1 = readAll(s1.stream);
    h.toolCall("use-1");
    const held1 = client.callTool({ name: "read", arguments: {} }, undefined, CALL_OPTIONS);
    const parts1 = await p1;
    expect(parts1.some((part) => part.type === "tool-call")).toBe(true);
    // The next step brings no result: abandon.
    const next: LanguageModelV3Prompt = [...USER, { role: "user", content: [{ type: "text", text: "other" }] }];
    const s2p = h.runner.stream("m", { prompt: next, tools: TOOLS });
    expect(((await held1) as CallToolResult).isError).toBe(true);
    // The old prompt keeps going: another MCP call first, then its ACP tool_call.
    let late: CallToolResult | undefined;
    void client
      .callTool({ name: "read", arguments: {} }, undefined, CALL_OPTIONS)
      .then((result) => { late = result as CallToolResult; })
      .catch(() => {});
    await tick(150);
    h.toolCall("use-2");
    await tick(150);
    expect(late?.isError).toBe(true);
    h.prompts[0]!.resolve({ stopReason: "cancelled" });
    const s2 = await s2p;
    void readAll(s2.stream);
  });

  it("P4 a resumed step aborted by the request ends cancelled and releases the lease once", async () => {
    const h = await harness();
    const client = await mcp(h.bridge);
    const s1 = await h.runner.stream("m", { prompt: USER, tools: TOOLS });
    const p1 = readAll(s1.stream);
    h.toolCall("use-1");
    const held = client.callTool({ name: "read", arguments: {} }, undefined, CALL_OPTIONS);
    await p1;
    const aborter = new AbortController();
    const prompt: LanguageModelV3Prompt = [
      ...USER,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "use-1", toolName: "read", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "use-1", toolName: "read", output: { type: "text", value: "A" } }] },
    ];
    const s2 = await h.runner.stream("m", { prompt, tools: TOOLS, abortSignal: aborter.signal });
    const p2 = readAll(s2.stream);
    expect(((await held) as CallToolResult).content).toEqual([{ type: "text", text: "A" }]);
    aborter.abort();
    await tick(20);
    expect(h.notifies).toContain("session/cancel");
    h.prompts[0]!.resolve({ stopReason: "cancelled" });
    const parts = await p2;
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "other" } });
    expect(h.releases()).toBe(1);
  });

  it("P5 process death while a call is held releases once and answers the call", async () => {
    const h = await harness();
    const client = await mcp(h.bridge);
    const s1 = await h.runner.stream("m", { prompt: USER, tools: TOOLS });
    const p1 = readAll(s1.stream);
    h.toolCall("use-1");
    const held = client.callTool({ name: "read", arguments: {} }, undefined, CALL_OPTIONS);
    await p1;
    h.processSignal.abort(new Error("grok exited"));
    expect(((await held) as CallToolResult).isError).toBe(true);
    expect(h.releases()).toBe(1);
  });
});
