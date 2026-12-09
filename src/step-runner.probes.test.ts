import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart, LanguageModelV3StreamResult } from "@ai-sdk/provider";
import { type AcpAgent, type TurnSession, AcpSessions, connectAgent } from "./acp.js";
import { SessionProcesses } from "./process.js";
import { AcpStepRunner } from "./step-runner.js";
import { createTurnResolver } from "./turn.js";
import { GrokBuildLanguageModel } from "./language-model.js";

const FAKE = fileURLToPath(new URL("./testing/fake-acp-grok.mjs", import.meta.url));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

function setup(env: Record<string, string> = {}, sessionID = "ses_p") {
  const dir = mkdtempSync(path.join(tmpdir(), "p-"));
  const logFile = path.join(dir, "calls.jsonl");
  const processes = new SessionProcesses<AcpAgent>({
    command: "grok", idleTimeoutMs: 60_000, startupTimeoutMs: 10_000,
    ready: (g) => connectAgent(g), launch: () => ({ file: process.execPath, args: [FAKE] }),
    env: { ...process.env, FAKE_GROK_LOG: logFile, ...env },
  });
  const sessions = new AcpSessions(processes);
  let sid = sessionID;
  const runner = new AcpStepRunner(sessions, async () => ({ sessionID: sid, cwd: dir }));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  cleanups.push(() => processes.stopAll());
  const calls = (m: string) => existsSync(logFile)
    ? readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((c: any) => c.method === m) : [];
  return { dir, sessions, runner, calls, setSid: (s: string) => { sid = s; } };
}
const opts = (abortSignal?: AbortSignal): LanguageModelV3CallOptions => ({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }], abortSignal });
async function collect(s: ReadableStream<LanguageModelV3StreamPart>) {
  const out: LanguageModelV3StreamPart[] = []; const r = s.getReader();
  for (;;) { const { value, done } = await r.read(); if (done) return out; out.push(value); }
}
const within = <T,>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<"TIMEOUT">((r) => setTimeout(() => r("TIMEOUT"), ms))]);
function observe(sessions: AcpSessions) {
  const o = { releases: 0, turns: [] as TurnSession[] };
  const open = sessions.open.bind(sessions);
  sessions.open = async (id, op) => { const t = await open(id, op); o.turns.push(t); return { ...t, release: () => { o.releases++; t.release(); } }; };
  return o;
}
function fixture(dir: string, n: number, sid = "ses_fix") {
  const notifications = [] as any[];
  for (let i = 0; i < n; i++) notifications.push({ sessionId: sid, update: { sessionUpdate: i % 2 ? "agent_message_chunk" : "agent_thought_chunk", content: { type: "text", text: `c${i}` }, messageId: `m${Math.floor(i / 4)}` } });
  const file = path.join(dir, "fx.json");
  writeFileSync(file, JSON.stringify({ notifications, result: { stopReason: "max_tokens", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, thoughtTokens: 2, cachedReadTokens: 3 } } }));
  return file;
}

describe("abort and cancellation", () => {
  it("P1 an abort already set when stream() is called never sends the prompt and finishes cancelled", async () => {
    const { runner, sessions, calls } = setup({ FAKE_GROK_PROMPT: "hang" });
    const o = observe(sessions);
    const a = new AbortController(); a.abort();
    const { stream } = await runner.stream("grok-4.7", opts(a.signal));
    const res = await within(collect(stream), 3000);
    expect(res).not.toBe("TIMEOUT");
    const parts = res as LanguageModelV3StreamPart[];
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "other", raw: "cancelled" } });
    expect(calls("session/prompt")).toHaveLength(0);
    expect(o.releases).toBe(1);
    expect(o.turns[0]!.agent.updates.size).toBe(0);
  });
  it("P2 an abort while the session is opening never sends the prompt and finishes cancelled", async () => {
    const { runner, sessions, calls } = setup({ FAKE_GROK_PROMPT: "hang" });
    const o = observe(sessions);
    const a = new AbortController();
    const pending = runner.stream("grok-4.7", opts(a.signal));
    a.abort();
    const { stream } = await pending;
    const res = await within(collect(stream), 3000);
    expect(res).not.toBe("TIMEOUT");
    const parts = res as LanguageModelV3StreamPart[];
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "other", raw: "cancelled" } });
    expect(calls("session/prompt")).toHaveLength(0);
    expect(o.releases).toBe(1);
    expect(o.turns[0]!.agent.updates.size).toBe(0);
  });
  it("P3 consumer cancel: session/cancel, one release, listener removed; next turn works", async () => {
    const { runner, sessions, calls } = setup({ FAKE_GROK_PROMPT: "hang" });
    const o = observe(sessions);
    const { stream } = await runner.stream("grok-4.7", opts());
    const r = stream.getReader(); await r.read(); await r.cancel();
    await new Promise((x) => setTimeout(x, 300));
    expect(calls("session/cancel")).toHaveLength(1);
    expect(o.releases).toBe(1);
    expect(o.turns[0]!.agent.updates.size).toBe(0);
    const a = new AbortController();
    const t2 = await runner.stream("grok-4.7", opts(a.signal));
    const c2 = collect(t2.stream); setTimeout(() => a.abort(), 200);
    const res = await within(c2, 3000);
    expect(res).not.toBe("TIMEOUT");
    expect(o.releases).toBe(2);
  });
});

describe("turn lifecycle and error reporting", () => {
  it("P4 200-chunk turn: no chunk lost before finish, lifecycle balanced, ids unique, usage mapped, 20 turns no listener leak", async () => {
    const d = mkdtempSync(path.join(tmpdir(), "fx-"));
    cleanups.push(() => rmSync(d, { recursive: true, force: true }));
    const { runner, sessions, calls } = setup({ FAKE_GROK_FIXTURE: fixture(d, 200) });
    const o = observe(sessions);
    for (let t = 0; t < 20; t++) {
      const parts = await collect((await runner.stream("grok-4.7", opts())).stream);
      const deltas = parts.filter((p: any) => p.type.endsWith("-delta")).map((p: any) => p.delta);
      expect(deltas).toHaveLength(200);
      expect(deltas[199]).toBe("c199");
      const types = parts.map((p) => p.type);
      expect(types.at(-1)).toBe("finish");
      const open = new Set<string>(); const seen = new Set<string>();
      for (const p of parts as any[]) {
        if (p.type.endsWith("-start") && p.type !== "stream-start") { expect(seen.has(p.id)).toBe(false); seen.add(p.id); open.add(p.id); }
        if (p.type.endsWith("-end")) { expect(open.delete(p.id)).toBe(true); }
        if (p.type.endsWith("-delta")) expect(open.has(p.id)).toBe(true);
      }
      expect(open.size).toBe(0);
      const fin: any = parts.at(-1);
      expect(fin.finishReason).toEqual({ unified: "length", raw: "max_tokens" });
      expect(fin.usage.inputTokens.total).toBe(10); expect(fin.usage.outputTokens.total).toBe(5);
      expect(fin.usage.outputTokens.reasoning).toBe(2); expect(fin.usage.inputTokens.cacheRead).toBe(3);
    }
    expect(o.releases).toBe(20);
    expect(o.turns[0]!.agent.updates.size).toBe(0);
    expect(calls("session/prompt")).toHaveLength(20);
    expect(calls("session/new")).toHaveLength(1);
  });
  it("P5 plan-limit error reaches doStream consumer as the RequestError, one prompt, release once", async () => {
    const { runner, sessions, calls } = setup({ FAKE_GROK_PROMPT: "fail" });
    const o = observe(sessions);
    const model = new GrokBuildLanguageModel("grok-4.7", runner);
    const parts = await collect((await model.doStream(opts())).stream);
    const err: any = parts.find((p) => p.type === "error");
    expect(err.error.message).toBe("You've reached your plan's usage limit. Try again later or upgrade your plan.");
    expect(err.error.code).toBe(-32000);
    await new Promise((x) => setTimeout(x, 300));
    expect(calls("session/prompt")).toHaveLength(1);
    expect(o.releases).toBe(1);
    expect(o.turns[0]!.agent.updates.size).toBe(0);
  });
  it("P6 doStream rejects with the identical resolver error", async () => {
    const { sessions } = setup();
    const e = new Error("boom");
    const model = new GrokBuildLanguageModel("grok-4.7", new AcpStepRunner(sessions, async () => { throw e; }));
    await expect(model.doStream(opts())).rejects.toBe(e);
  });
  it("P7 process killed mid-turn: error part is signal reason, release once, listener removed, next turn gets fresh process", async () => {
    const { runner, sessions } = setup({ FAKE_GROK_PROMPT: "hang" });
    const o = observe(sessions);
    const { stream } = await runner.stream("grok-4.7", opts());
    const c = collect(stream);
    await new Promise((x) => setTimeout(x, 200));
    process.kill(o.turns[0]!.process.pid!);
    const parts = await within(c, 5000);
    expect(parts).not.toBe("TIMEOUT");
    const err: any = (parts as any[]).find((p) => p.type === "error");
    expect(err).toBeDefined();
    expect(err.error).toBe(o.turns[0]!.signal.reason);
    expect(o.releases).toBe(1);
    expect(o.turns[0]!.agent.updates.size).toBe(0);
    const a = new AbortController();
    const t2 = await runner.stream("grok-4.7", opts(a.signal));
    const c2 = collect(t2.stream); setTimeout(() => a.abort(), 200);
    expect(await within(c2, 3000)).not.toBe("TIMEOUT");
    expect(o.turns[1]!.process).not.toBe(o.turns[0]!.process);
  });
  it("P8 A1: overlapping turns on one OpenCode session run one after another, each gets only its own deltas", async () => {
    const d = mkdtempSync(path.join(tmpdir(), "fx-"));
    cleanups.push(() => rmSync(d, { recursive: true, force: true }));
    const { runner, sessions, calls } = setup({ FAKE_GROK_FIXTURE: fixture(d, 40) });
    const o = observe(sessions);
    // Overlapping: both calls are issued before either stream is consumed.
    const [ta, tb] = await Promise.all([runner.stream("grok-4.7", opts()), runner.stream("grok-4.7", opts())]);
    // The second call resolved only after the first turn's stream had fully ended.
    expect(o.releases).toBeGreaterThanOrEqual(1);
    const [pa, pb] = await Promise.all([collect(ta.stream), collect(tb.stream)]);
    const deltas = (parts: LanguageModelV3StreamPart[]) => parts.filter((p: any) => p.type.endsWith("-delta")).map((p: any) => p.delta);
    const expected = Array.from({ length: 40 }, (_, i) => `c${i}`);
    expect(deltas(pa)).toEqual(expected);
    expect(deltas(pb)).toEqual(expected);
    const prompts = calls("session/prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]!.params.sessionId).toBe(prompts[0]!.params.sessionId);
    expect(o.releases).toBe(2);
    expect(o.turns[0]!.process).toBe(o.turns[1]!.process);
    expect(o.turns[1]!.agent.updates.size).toBe(0);
  });
  it("P8b a turn queued behind a running one, aborted while waiting, finishes cancelled without a prompt and frees the next turn", async () => {
    const { runner, sessions, calls } = setup({ FAKE_GROK_PROMPT: "hang" });
    const o = observe(sessions);
    const t1 = await runner.stream("grok-4.7", opts());
    const queued = new AbortController();
    const t2 = runner.stream("grok-4.7", opts(queued.signal));
    await new Promise((x) => setTimeout(x, 200));
    // Turn 2 waits for turn 1 instead of sending its own prompt.
    expect(calls("session/prompt")).toHaveLength(1);
    queued.abort();
    const t3 = runner.stream("grok-4.7", opts());
    // End turn 1: consumer cancel sends session/cancel and the stream closes.
    const r1 = t1.stream.getReader();
    await r1.read();
    await r1.cancel();
    const parts2 = await within(collect((await t2).stream), 3000);
    expect(parts2).not.toBe("TIMEOUT");
    expect((parts2 as LanguageModelV3StreamPart[]).at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "other", raw: "cancelled" } });
    // The turn queued after it still runs and gets its own prompt.
    const t3s = await within(t3, 3000);
    expect(t3s).not.toBe("TIMEOUT");
    const r3 = (t3s as LanguageModelV3StreamResult).stream.getReader();
    await r3.read();
    await r3.cancel();
    await new Promise((x) => setTimeout(x, 200));
    // Turn 1 + turn 3 prompted; the aborted turn 2 did not. All three released.
    expect(calls("session/prompt")).toHaveLength(2);
    expect(o.releases).toBe(3);
  });
  it("P9 two OpenCode sessions concurrently get separate processes and own updates", async () => {
    const d = mkdtempSync(path.join(tmpdir(), "fx-"));
    cleanups.push(() => rmSync(d, { recursive: true, force: true }));
    const { sessions, dir } = setup({ FAKE_GROK_FIXTURE: fixture(d, 40) });
    const o = observe(sessions);
    const mk = (id: string) => new AcpStepRunner(sessions, async () => ({ sessionID: id, cwd: dir }));
    const [a, b] = await Promise.all([mk("s1").stream("grok-4.7", opts()), mk("s2").stream("grok-4.7", opts())]);
    const [pa, pb] = await Promise.all([collect(a.stream), collect(b.stream)]);
    const n = (ps: any[]) => ps.filter((p) => p.type.endsWith("-delta")).length;
    expect(n(pa)).toBe(40); expect(n(pb)).toBe(40);
    expect(o.turns[0]!.process).not.toBe(o.turns[1]!.process);
  });
  it("P10 turn resolver edge cases", async () => {
    const e = new Error("get failed");
    const r = createTurnResolver({ get: async () => { throw e; } });
    await expect(r({ prompt: [], headers: { "x-opencode-session-id": "s" } })).rejects.toBe(e);
    const ok = createTurnResolver({ get: async () => ({ location: { directory: "/w" } }) });
    await expect(ok({ prompt: [] })).rejects.toThrow("Grok Build model call is missing the x-opencode-session-id header");
    await expect(ok({ prompt: [], headers: { "x-opencode-session-id": "" } })).rejects.toThrow("missing the x-opencode-session-id");
    await expect(ok({ prompt: [], headers: { "x-opencode-session-id": undefined } })).rejects.toThrow("missing");
    const t = await ok({ prompt: [], headers: { "x-opencode-session-id": "s" }, providerOptions: { "grok-build": { reasoningEffort: 3 as any } } });
    expect(t.effort).toBeUndefined();
    const t2 = await ok({ prompt: [], headers: { "x-opencode-session-id": "s" }, providerOptions: { "grok-build": { reasoningEffort: "low" } } });
    expect(t2).toEqual({ sessionID: "s", cwd: "/w", effort: "low" });
  });
  it("P11 plugin stop mid-turn: the error part is the process signal's reason", async () => {
    const { runner, sessions } = setup({ FAKE_GROK_PROMPT: "hang" });
    const o = observe(sessions);
    const { stream } = await runner.stream("grok-4.7", opts());
    const c = collect(stream);
    await new Promise((x) => setTimeout(x, 200));
    await o.turns[0]!.process.stop("session deleted");
    const parts: any[] = await c;
    const err = parts.find((p) => p.type === "error");
    expect(err.error).toBe(o.turns[0]!.signal.reason);
    expect(err.error.name).toBe("ProcessStoppedError");
  });
});