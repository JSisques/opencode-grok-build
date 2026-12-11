import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LanguageModelV3CallOptions, LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { type AcpAgent, AcpSessions, connectAgent } from "./acp.js";
import { SessionProcesses } from "./process.js";
import { AcpStepRunner } from "./step-runner.js";
import { startToolBridge } from "./tool-bridge.js";

const FAKE_ACP_GROK = fileURLToPath(new URL("./testing/fake-acp-grok.mjs", import.meta.url));

interface Call {
  pid: number;
  method: string;
  params: any;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A runner over the fake ACP agent in tool mode, with a real tool bridge per process (S6). */
function setup(env: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "grok-bridge-step-"));
  const logFile = path.join(dir, "calls.jsonl");
  const processes = new SessionProcesses<AcpAgent>({
    command: "grok",
    idleTimeoutMs: 60_000,
    startupTimeoutMs: 10_000,
    ready: (grok) => connectAgent(grok, { startBridge: startToolBridge }),
    launch: () => ({ file: process.execPath, args: [FAKE_ACP_GROK] }),
    env: { ...process.env, FAKE_GROK_LOG: logFile, FAKE_GROK_PROMPT: "tool", ...env },
  });
  const sessions = new AcpSessions(processes);
  const releases = { count: 0 };
  const open = sessions.open.bind(sessions);
  sessions.open = async (sessionID, options) => {
    const turn = await open(sessionID, options);
    return { ...turn, release: () => { releases.count += 1; turn.release(); } };
  };
  const runner = new AcpStepRunner(sessions, async () => ({ sessionID: "ses_test", cwd: dir }));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  cleanups.push(() => processes.stopAll());
  const calls = (method: string): Call[] => {
    if (!existsSync(logFile)) return [];
    return readFileSync(logFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Call)
      .filter((call) => call.method === method);
  };
  return { runner, calls, releases };
}

const TOOLS: LanguageModelV3CallOptions["tools"] = [
  { type: "function", name: "read", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
  { type: "function", name: "bash", inputSchema: { type: "object" } },
  { type: "provider", id: "x.web_search", name: "web_search", args: {} },
];

const USER: LanguageModelV3Prompt = [{ role: "user", content: [{ type: "text", text: "Read a.txt" }] }];

/** The prompt of the next step: the history plus OpenCode's result for `toolCallId`. */
function withResult(prompt: LanguageModelV3Prompt, toolCallId: string, value: string): LanguageModelV3Prompt {
  return [
    ...prompt,
    { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName: "read", input: { path: "a.txt" } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "read", output: { type: "text", value } }] },
  ];
}

const CANCELLED_RESULT = { content: [{ type: "text", text: "OpenCode cancelled this tool call" }], isError: true };

async function step(runner: AcpStepRunner, prompt: LanguageModelV3Prompt, abortSignal?: AbortSignal): Promise<LanguageModelV3StreamPart[]> {
  const { stream } = await runner.stream("grok-4.7", { prompt, tools: TOOLS, abortSignal });
  const parts: LanguageModelV3StreamPart[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return parts;
    parts.push(value);
  }
}

function texts(parts: LanguageModelV3StreamPart[]): string {
  return parts.map((part) => (part.type === "text-delta" ? part.delta : "")).join("");
}

function finish(parts: LanguageModelV3StreamPart[]) {
  return parts.find((part) => part.type === "finish");
}

describe("AcpStepRunner with the tool bridge (issue #7)", () => {
  it("lists the step's function tools and ends the step with the held call as a tool call (S2, S3, S4)", async () => {
    const { runner, calls } = setup({ FAKE_GROK_TOOL: "read", FAKE_GROK_TOOL_INPUT: '{"path":"a.txt"}' });

    const parts = await step(runner, USER);

    expect(calls("mcp-tools").map((call) => call.params)).toEqual([["read", "bash"]]);
    expect(parts.filter((part) => part.type === "tool-call")).toEqual([
      { type: "tool-call", toolCallId: "use-1", toolName: "read", input: '{"path":"a.txt"}' },
    ]);
    expect(finish(parts)).toMatchObject({ finishReason: { unified: "tool-calls" } });
    expect(parts.at(-1)?.type).toBe("finish");
    // The call is still held: Grok has no result yet.
    expect(calls("mcp-result")).toEqual([]);
  });

  it("resolves the held call with the next step's tool result and streams the rest of the same prompt (S3)", async () => {
    const { runner, calls } = setup();
    await step(runner, USER);

    const parts = await step(runner, withResult(USER, "use-1", "A"));

    expect(calls("mcp-result").map((call) => call.params)).toEqual([{ content: [{ type: "text", text: "A" }] }]);
    expect(texts(parts)).toBe("Tool said: A");
    expect(finish(parts)).toMatchObject({ finishReason: { unified: "stop", raw: "end_turn" } });
    expect(calls("session/prompt")).toHaveLength(1);
  });

  it("turns each tool call of one prompt into its own step, in order (S4)", async () => {
    const { runner } = setup({ FAKE_GROK_TOOL_COUNT: "2" });
    await step(runner, USER);

    const second = await step(runner, withResult(USER, "use-1", "A"));
    expect(texts(second)).toBe("Tool said: A");
    expect(second.filter((part) => part.type === "tool-call").map((part) => (part as { toolCallId: string }).toolCallId)).toEqual(["use-2"]);
    expect(finish(second)).toMatchObject({ finishReason: { unified: "tool-calls" } });

    const third = await step(runner, withResult(withResult(USER, "use-1", "A"), "use-2", "B"));
    expect(texts(third)).toBe("Tool said: B");
    expect(finish(third)).toMatchObject({ finishReason: { unified: "stop" } });
  });

  it("keeps the process lease while the call is held and releases it once when the prompt ends", async () => {
    const { runner, releases } = setup();
    await step(runner, USER);
    expect(releases.count).toBe(0);

    await step(runner, withResult(USER, "use-1", "A"));
    expect(releases.count).toBe(1);
  });

  it("cancels the prompt and answers the held call as cancelled when OpenCode aborts while the call is held (#9)", async () => {
    const { runner, calls, releases } = setup();
    const abort = new AbortController();
    await step(runner, USER, abort.signal);

    abort.abort();

    await vi.waitFor(() => expect(releases.count).toBe(1));
    expect(calls("session/cancel")).toHaveLength(1);
    const answered = calls("mcp-result").map((call) => call.params);
    expect(answered.length + calls("mcp-cancelled").length).toBe(1);
    for (const result of answered) expect(result).toEqual(CANCELLED_RESULT);
    // A cancelled turn is never sent again.
    expect(calls("session/prompt")).toHaveLength(1);

    // The process and session still serve the next turn.
    const parts = await step(runner, [...USER, { role: "user", content: [{ type: "text", text: "Again" }] }]);
    expect(finish(parts)).toMatchObject({ finishReason: { unified: "tool-calls" } });
    expect(calls("session/prompt")).toHaveLength(2);
  });

  it("answers the held call with an error, cancels the old prompt and runs a new one when the next step brings no result (A4)", async () => {
    const { runner, calls } = setup();
    await step(runner, USER);

    const next: LanguageModelV3Prompt = [...USER, { role: "user", content: [{ type: "text", text: "Never mind" }] }];
    const parts = await step(runner, next);

    // The old call ended: Grok either read the error answer or aborted the call on `session/cancel`,
    // whichever reached it first; it never got a successful result.
    const answered = calls("mcp-result").map((call) => call.params);
    const aborted = calls("mcp-cancelled");
    expect(answered.length + aborted.length).toBe(1);
    for (const result of answered) {
      expect(result).toEqual(CANCELLED_RESULT);
    }
    expect(calls("session/cancel")).toHaveLength(1);
    const prompts = calls("session/prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]!.params.prompt).toEqual([{ type: "text", text: "Never mind" }]);
    // The old prompt's late updates never reach the new step.
    expect(texts(parts)).not.toContain("OpenCode did not return");
    expect(parts.filter((part) => part.type === "tool-call")).toHaveLength(1);
  });
});
