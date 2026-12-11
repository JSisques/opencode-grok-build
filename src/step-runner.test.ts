import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { type AcpAgent, type TurnSession, AcpSessions, connectAgent } from "./acp.js";
import { SessionProcesses } from "./process.js";
import { AcpStepRunner } from "./step-runner.js";

const FAKE_ACP_GROK = fileURLToPath(new URL("./testing/fake-acp-grok.mjs", import.meta.url));
const RECORDED_FIXTURE = fileURLToPath(new URL("./testing/fixtures/acp-turn.json", import.meta.url));
const GROK_TURN_FIXTURE = fileURLToPath(new URL("./testing/fixtures/grok-turn.json", import.meta.url));

interface Call {
  pid: number;
  method: string;
  params: Record<string, any>;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function setup(env: Record<string, string> = {}, dir = mkdtempSync(path.join(tmpdir(), "grok-step-"))) {
  const logFile = path.join(dir, "calls.jsonl");
  const processes = new SessionProcesses<AcpAgent>({
    command: "grok",
    idleTimeoutMs: 60_000,
    startupTimeoutMs: 10_000,
    ready: (grok) => connectAgent(grok),
    launch: () => ({ file: process.execPath, args: [FAKE_ACP_GROK] }),
    env: { ...process.env, FAKE_GROK_LOG: logFile, ...env },
  });
  const sessions = new AcpSessions(processes);
  const runner = new AcpStepRunner(sessions, async () => ({ sessionID: "ses_test", cwd: dir }));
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
  return { dir, processes, sessions, runner, calls };
}

function callOptions(abortSignal?: AbortSignal): LanguageModelV3CallOptions {
  return {
    prompt: [{ role: "user", content: [{ type: "text", text: "What happened?" }] }],
    abortSignal,
  };
}

async function collect(stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> {
  const parts: LanguageModelV3StreamPart[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return parts;
    parts.push(value);
  }
}

function ofType<T extends LanguageModelV3StreamPart["type"]>(parts: LanguageModelV3StreamPart[], type: T) {
  return parts.filter((part): part is Extract<LanguageModelV3StreamPart, { type: T }> => part.type === type);
}

/** The fake reads FAKE_GROK_FIXTURE lazily, so the file may be written after setup. */
function fixtureFile(dir: string, fixture: unknown): string {
  const file = path.join(dir, "acp-fixture.json");
  writeFileSync(file, JSON.stringify(fixture));
  return file;
}

/** Wraps `sessions.open` to observe the turn session without changing what the runner sees. */
function observeTurns(sessions: AcpSessions): { releases: number; turns: TurnSession[] } {
  const observed = { releases: 0, turns: [] as TurnSession[] };
  const open = sessions.open.bind(sessions);
  sessions.open = async (sessionID, options) => {
    const turn = await open(sessionID, options);
    observed.turns.push(turn);
    return { ...turn, release: () => { observed.releases += 1; turn.release(); } };
  };
  return observed;
}

describe("AcpStepRunner", () => {
  it("streams reasoning and text parts in order, then finishes with the mapped stop reason and usage", async () => {
    const { runner } = setup({ FAKE_GROK_FIXTURE: RECORDED_FIXTURE });
    const { stream } = await runner.stream("grok-4.7", callOptions());
    const parts = await collect(stream);

    expect(parts.map((part) => part.type)).toEqual([
      "stream-start",
      "reasoning-start", "reasoning-delta", "reasoning-delta", "reasoning-end",
      "text-start", "text-delta", "text-delta", "text-end",
      "text-start", "text-delta", "text-end",
      "finish",
    ]);
    expect(parts[0]).toEqual({ type: "stream-start", warnings: [] });
    expect(ofType(parts, "reasoning-delta").map((part) => part.delta).join("")).toBe(
      "The user wants a status update. I'll summarize the build output.",
    );
    expect(ofType(parts, "text-delta").map((part) => part.delta).join("")).toBe(
      "The build passed in 42 seconds.Tests are green.",
    );
    expect(parts.find((part) => part.type === "finish")).toEqual({
      type: "finish",
      finishReason: { unified: "stop", raw: "end_turn" },
      usage: {
        inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: undefined, text: undefined, reasoning: undefined },
      },
    });
  });

  it("finishes a replayed real Grok turn with the usage recorded in result._meta", async () => {
    const { runner } = setup({ FAKE_GROK_FIXTURE: GROK_TURN_FIXTURE });
    const { stream } = await runner.stream("grok-4.7", callOptions());
    const parts = await collect(stream);

    expect(parts.map((part) => part.type)).toEqual([
      "stream-start",
      "reasoning-start",
      ...Array(14).fill("reasoning-delta"),
      "reasoning-end",
      "text-start", "text-delta", "text-delta", "text-end",
      "finish",
    ]);
    expect(ofType(parts, "reasoning-delta").map((part) => part.delta).join("")).toBe(
      "The user wants a simple hello in one short sentence, no tools.",
    );
    expect(ofType(parts, "text-delta").map((part) => part.delta).join("")).toBe("Hello.");
    const [finish] = ofType(parts, "finish");
    expect(finish).toMatchObject({
      finishReason: { unified: "stop", raw: "end_turn" },
      usage: {
        inputTokens: { total: 13026, cacheRead: 1152, cacheWrite: 0 },
        outputTokens: { total: 16, reasoning: 14 },
      },
    });
  });

  it("ignores updates of another session", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "grok-step-"));
    const fixture = fixtureFile(dir, {
      notifications: [
        { sessionId: "ses_mine", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "mine" }, messageId: "m1" } },
        { sessionId: "ses_other", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "not-mine" }, messageId: "m2" } },
      ],
      result: { stopReason: "end_turn" },
    });
    const { runner } = setup({ FAKE_GROK_FIXTURE: fixture }, dir);
    const { stream } = await runner.stream("grok-4.7", callOptions());
    const parts = await collect(stream);

    expect(ofType(parts, "text-delta").map((part) => part.delta)).toEqual(["mine"]);
    expect(parts.map((part) => part.type)).not.toContain("error");
  });

  it("ignores unknown update types without failing the turn", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "grok-step-"));
    const fixture = fixtureFile(dir, {
      notifications: [
        { sessionId: "ses_test", update: { sessionUpdate: "available_commands_update", availableCommands: [] } },
        { sessionId: "ses_test", update: { sessionUpdate: "usage_update", used: 1, size: 2 } },
      ],
      result: { stopReason: "end_turn" },
    });
    const { runner } = setup({ FAKE_GROK_FIXTURE: fixture }, dir);
    const { stream } = await runner.stream("grok-4.7", callOptions());
    const parts = await collect(stream);

    expect(parts.map((part) => part.type)).toEqual(["stream-start", "finish"]);
  });

  it("delivers a prompt error to the stream as-is and never retries", async () => {
    const { runner, calls } = setup({ FAKE_GROK_PROMPT: "fail" });
    const { stream } = await runner.stream("grok-4.7", callOptions());
    const parts = await collect(stream);

    expect(parts.map((part) => part.type)).toEqual(["stream-start", "error"]);
    const [error] = ofType(parts, "error");
    expect(error?.error).toBeInstanceOf(Error);
    expect((error?.error as Error).message).toContain("usage limit");
    expect(calls("session/prompt")).toHaveLength(1);
  });

  it("rejects stream() with the same error when the turn cannot be resolved", async () => {
    const failure = new Error("missing session header");
    const { sessions } = setup();
    const runner = new AcpStepRunner(sessions, async () => {
      throw failure;
    });
    await expect(runner.stream("grok-4.7", callOptions())).rejects.toBe(failure);
  });

  it("rejects stream() with the same error when the session cannot be opened", async () => {
    const { runner } = setup({ FAKE_GROK_INIT: "fail" });
    await expect(runner.stream("grok-4.7", callOptions())).rejects.toThrow("initialize failed");
  });

  it("rejects stream() with the same error when the prompt has no user text", async () => {
    const { runner } = setup();
    await expect(runner.stream("grok-4.7", { prompt: [] })).rejects.toThrow("No user text in prompt");
  });

  it("cancels the Grok session when the request aborts and finishes with cancelled", async () => {
    const { runner, sessions, calls } = setup({ FAKE_GROK_PROMPT: "hang" });
    const observed = observeTurns(sessions);
    const abort = new AbortController();
    const { stream } = await runner.stream("grok-4.7", callOptions(abort.signal));
    const collected = collect(stream);
    abort.abort();
    const parts = await collected;

    expect(parts.map((part) => part.type)).toEqual(["stream-start", "finish"]);
    expect(ofType(parts, "finish")[0]).toMatchObject({ finishReason: { unified: "other", raw: "cancelled" } });
    const cancels = calls("session/cancel");
    expect(cancels).toHaveLength(1);
    expect(cancels[0]?.params).toEqual({ sessionId: observed.turns[0]?.sessionId });
  });

  it("holds the next turn until Grok ends a cancelled prompt, so its late updates never reach the next turn", async () => {
    const { runner, calls } = setup({ FAKE_GROK_PROMPT: "cancel-late" });
    const first = await runner.stream("grok-4.7", callOptions());
    const reader = first.stream.getReader();
    await reader.read();
    await reader.cancel();

    const { stream } = await runner.stream("grok-4.7", callOptions());
    const parts = await collect(stream);

    expect(ofType(parts, "text-delta").map((part) => part.delta)).toEqual(["fresh"]);
    expect(ofType(parts, "finish")[0]).toMatchObject({ finishReason: { unified: "stop", raw: "end_turn" } });
    expect(calls("session/cancel")).toHaveLength(1);
    expect(calls("session/prompt")).toHaveLength(2);
  });

  it("stops the process when Grok never ends a cancelled prompt, and the next turn resumes the session", async () => {
    const { dir, sessions, calls } = setup({ FAKE_GROK_PROMPT: "ignore-cancel" });
    const runner = new AcpStepRunner(sessions, async () => ({ sessionID: "ses_test", cwd: dir }), { cancelDeadlineMs: 300 });
    const abort = new AbortController();
    const { stream } = await runner.stream("grok-4.7", callOptions(abort.signal));
    const collected = collect(stream);
    abort.abort();
    const parts = await collected;

    expect(parts.map((part) => part.type)).toEqual(["stream-start", "finish"]);
    expect(ofType(parts, "finish")[0]).toMatchObject({ finishReason: { unified: "other", raw: "cancelled" } });

    const next = await collect((await runner.stream("grok-4.7", callOptions())).stream);
    expect(ofType(next, "finish")[0]).toMatchObject({ finishReason: { unified: "stop", raw: "end_turn" } });
    const prompts = calls("session/prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]!.pid).not.toBe(prompts[0]!.pid);
    expect(calls("session/load")).toHaveLength(1);
  });

  it("releases the turn session exactly once when the turn succeeds", async () => {
    const { runner, sessions } = setup({ FAKE_GROK_FIXTURE: RECORDED_FIXTURE });
    const observed = observeTurns(sessions);
    const { stream } = await runner.stream("grok-4.7", callOptions());
    await collect(stream);

    expect(observed.releases).toBe(1);
  });

  it("releases the turn session exactly once when the prompt fails", async () => {
    const { runner, sessions } = setup({ FAKE_GROK_PROMPT: "fail" });
    const observed = observeTurns(sessions);
    const { stream } = await runner.stream("grok-4.7", callOptions());
    await collect(stream);

    expect(observed.releases).toBe(1);
  });

  it("reports process death as an error part when the grok process stops mid-turn", async () => {
    const { runner, sessions } = setup({ FAKE_GROK_PROMPT: "hang" });
    const observed = observeTurns(sessions);
    const { stream } = await runner.stream("grok-4.7", callOptions());
    const collected = collect(stream);
    await observed.turns[0]!.process.stop("test");
    const parts = await collected;

    expect(parts.map((part) => part.type)).toEqual(["stream-start", "error"]);
    expect(ofType(parts, "error")[0]?.error).toBeInstanceOf(Error);
    expect(observed.releases).toBe(1);
  });

  it("ends an open text part before the error part when the process dies mid-turn", async () => {
    const { runner, sessions } = setup({ FAKE_GROK_PROMPT: "chunk-then-hang" });
    const observed = observeTurns(sessions);
    const { stream } = await runner.stream("grok-4.7", callOptions());
    const reader = stream.getReader();
    const parts: LanguageModelV3StreamPart[] = [];
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      parts.push(value);
      if (parts.some((part) => part.type === "text-delta")) break;
    }
    await observed.turns[0]!.process.stop("test");
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      parts.push(value);
    }

    expect(parts.map((part) => part.type)).toEqual(["stream-start", "text-start", "text-delta", "text-end", "error"]);
    expect(observed.releases).toBe(1);
  });

  it("applies the resolved reasoning effort to the Grok session", async () => {
    const { sessions, calls, dir } = setup();
    const runner = new AcpStepRunner(sessions, async () => ({ sessionID: "ses_test", cwd: dir, effort: "low" }));
    const { stream } = await runner.stream("grok-4.7", callOptions());
    await collect(stream);

    const effortCalls = calls("session/set_config_option").filter((call) => call.params.configId === "reasoning_effort");
    expect(effortCalls).toHaveLength(1);
    expect(effortCalls[0]?.params.value).toBe("low");
  });
});