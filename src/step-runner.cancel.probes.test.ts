import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { type AcpAgent, AcpSessions, connectAgent } from "./acp.js";
import { SessionProcesses } from "./process.js";
import { AcpStepRunner } from "./step-runner.js";

const FAKE_ACP_GROK = fileURLToPath(new URL("./testing/fake-acp-grok.mjs", import.meta.url));
interface Call { pid: number; method: string; params: Record<string, any> }
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup(env: Record<string, string>, cancelDeadlineMs?: number) {
  const dir = mkdtempSync(path.join(tmpdir(), "grok-v9-"));
  const logFile = path.join(dir, "calls.jsonl");
  const processes = new SessionProcesses<AcpAgent>({
    command: "grok", idleTimeoutMs: 60_000, startupTimeoutMs: 10_000,
    ready: (grok) => connectAgent(grok),
    launch: () => ({ file: process.execPath, args: [FAKE_ACP_GROK] }),
    env: { ...process.env, FAKE_GROK_LOG: logFile, ...env },
  });
  const sessions = new AcpSessions(processes);
  const counter = { releases: 0 };
  const open = sessions.open.bind(sessions);
  sessions.open = async (id, o) => { const t = await open(id, o); return { ...t, release: () => { counter.releases += 1; t.release(); } }; };
  const runner = new AcpStepRunner(sessions, async () => ({ sessionID: "ses_test", cwd: dir }), cancelDeadlineMs === undefined ? undefined : { cancelDeadlineMs });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  cleanups.push(() => processes.stopAll());
  const calls = (m: string): Call[] => !existsSync(logFile) ? [] :
    readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Call).filter((c) => c.method === m);
  return { processes, runner, calls, counter };
}
const opts = (abortSignal?: AbortSignal): LanguageModelV3CallOptions => ({ prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }], abortSignal });
async function collect(s: ReadableStream<LanguageModelV3StreamPart>) { const p: LanguageModelV3StreamPart[] = []; const r = s.getReader(); for (;;) { const { value, done } = await r.read(); if (done) return p; p.push(value); } }

describe("verifier probes (issue #9)", () => {
  it("V1 a cancelled turn that ends in time clears its deadline: the process is not stopped later (S3)", async () => {
    const { runner, calls, counter } = setup({ FAKE_GROK_PROMPT: "hang" }, 300);
    const abort = new AbortController();
    const done = collect((await runner.stream("grok-4.7", opts(abort.signal))).stream);
    await tick(200); abort.abort();
    const parts = await done;
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "cancelled" } });
    await tick(600);
    expect(counter.releases).toBe(1);
    const reader = (await runner.stream("grok-4.7", opts())).stream.getReader();
    await reader.read(); await tick(200);
    const prompts = calls("session/prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]!.pid).toBe(prompts[0]!.pid);
    expect(calls("session/load")).toHaveLength(0);
    await reader.cancel();
  });

  it("V2 cancel is idempotent: abort then consumer cancel sends one session/cancel and releases once (S1)", async () => {
    const { runner, calls, counter } = setup({ FAKE_GROK_PROMPT: "ignore-cancel" }, 300);
    const abort = new AbortController();
    const reader = (await runner.stream("grok-4.7", opts(abort.signal))).stream.getReader();
    await reader.read(); await tick(200);
    abort.abort(); await reader.cancel(); abort.abort();
    await tick(800);
    expect(calls("session/cancel")).toHaveLength(1);
    expect(counter.releases).toBe(1);
  });

  it("V3 a consumer cancel on a prompt Grok never ends does not block the next turn past the deadline (S3)", async () => {
    const { runner, calls, counter } = setup({ FAKE_GROK_PROMPT: "ignore-cancel" }, 300);
    const reader = (await runner.stream("grok-4.7", opts())).stream.getReader();
    await reader.read(); await tick(200); await reader.cancel();
    const parts = await collect((await runner.stream("grok-4.7", opts())).stream);
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "end_turn" } });
    expect(counter.releases).toBe(2);
    expect(calls("session/prompt")).toHaveLength(2);
    expect(calls("session/load")).toHaveLength(1);
  });

  it("V4 a turn aborted while queued behind a cancelling turn never sends its prompt (S4)", async () => {
    const { runner, calls, counter } = setup({ FAKE_GROK_PROMPT: "ignore-cancel" }, 400);
    const a = new AbortController();
    const first = collect((await runner.stream("grok-4.7", opts(a.signal))).stream);
    await tick(200); a.abort();
    const b = new AbortController();
    const queued = runner.stream("grok-4.7", opts(b.signal));
    await tick(50); b.abort();
    const second = await collect((await queued).stream);
    await first;
    expect(second.map((p) => p.type)).toEqual(["stream-start", "finish"]);
    expect(second.at(-1)).toMatchObject({ finishReason: { raw: "cancelled" } });
    expect(calls("session/prompt")).toHaveLength(1);
    expect(counter.releases).toBe(2);
  });

  it("V5 the process dying while a turn is cancelling ends it cancelled, never with an error (S4)", async () => {
    const { runner, processes, counter } = setup({ FAKE_GROK_PROMPT: "ignore-cancel" }, 5_000);
    const abort = new AbortController();
    const done = collect((await runner.stream("grok-4.7", opts(abort.signal))).stream);
    await tick(200); abort.abort(); await tick(100);
    await processes.stop("ses_test", "test kill");
    const parts = await done;
    expect(parts.some((p) => p.type === "error")).toBe(false);
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "cancelled" } });
    expect(counter.releases).toBe(1);
  });
});
