import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { SessionUpdate, StopReason } from "@agentclientprotocol/sdk";
import { createStreamMapper, mapStopReason, mapUsage } from "./stream-mapping.js";

type TurnFixture = {
  notifications: Array<{ sessionId: string; update: SessionUpdate }>;
  result: { stopReason: StopReason };
};

const turn: TurnFixture = JSON.parse(
  readFileSync(new URL("./testing/fixtures/acp-turn.json", import.meta.url), "utf8"),
);
const updates: SessionUpdate[] = turn.notifications.map((notification) => notification.update);

type GrokTurnFixture = {
  notifications: Array<{ sessionId: string; update: SessionUpdate }>;
  result: { stopReason: StopReason; _meta?: { usage?: Record<string, unknown> } };
};

const grokTurn: GrokTurnFixture = JSON.parse(
  readFileSync(new URL("./testing/fixtures/grok-turn.json", import.meta.url), "utf8"),
);

describe("createStreamMapper", () => {
  it("maps a recorded turn to reasoning and text parts", () => {
    const mapper = createStreamMapper();
    const parts = [...updates.flatMap((update) => mapper.map(update)), ...mapper.finish()];

    expect(parts.map((part) => part.type)).toEqual([
      "reasoning-start",
      "reasoning-delta",
      "reasoning-delta",
      "reasoning-end",
      "text-start",
      "text-delta",
      "text-delta",
      "text-end",
      "text-start",
      "text-delta",
      "text-end",
    ]);

    const deltas: string[] = [];
    for (const part of parts) {
      if (part.type === "reasoning-delta" || part.type === "text-delta") deltas.push(part.delta);
    }
    expect(deltas).toEqual([
      "The user wants a status update. ",
      "I'll summarize the build output.",
      "The build ",
      "passed in 42 seconds.",
      "Tests are green.",
    ]);
  });

  it("uses unique part ids and closes each started part exactly once", () => {
    const mapper = createStreamMapper();
    const parts = [...updates.flatMap((update) => mapper.map(update)), ...mapper.finish()];

    const startedIds = new Set<string>();
    for (const part of parts) {
      if (part.type === "reasoning-start" || part.type === "text-start") startedIds.add(part.id);
    }
    expect(startedIds.size).toBe(3);

    const closedIds = new Set<string>();
    for (const part of parts) {
      if (part.type === "reasoning-end" || part.type === "text-end") {
        expect(startedIds.has(part.id)).toBe(true);
        expect(closedIds.has(part.id)).toBe(false);
        closedIds.add(part.id);
      }
    }
    expect(closedIds.size).toBe(3);
  });

  it("closes the open part when the stream switches between text and reasoning", () => {
    const mapper = createStreamMapper();
    mapper.map({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm" }, messageId: "m1" });
    const message = mapper.map({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "hi" },
      messageId: "m1",
    });
    expect(message.map((part) => part.type)).toEqual(["reasoning-end", "text-start", "text-delta"]);
  });

  it("closes the open part when a new messageId arrives", () => {
    const mapper = createStreamMapper();
    mapper.map({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "one" }, messageId: "m1" });
    const next = mapper.map({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "two" },
      messageId: "m2",
    });
    expect(next.map((part) => part.type)).toEqual(["text-end", "text-start", "text-delta"]);
  });

  it("continues the open part for chunks with the same kind and messageId", () => {
    const mapper = createStreamMapper();
    mapper.map({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "a" }, messageId: "m1" });
    const second = mapper.map({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "b" },
      messageId: "m1",
    });
    expect(second.map((part) => part.type)).toEqual(["text-delta"]);
  });

  it("ends any open part on finish and stays closed afterwards", () => {
    const mapper = createStreamMapper();
    mapper.map({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
    expect(mapper.finish().map((part) => part.type)).toEqual(["reasoning-end"]);
    expect(mapper.finish()).toEqual([]);
  });

  it("ignores every other update type and non-text content without failing", () => {
    const mapper = createStreamMapper();
    mapper.map({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "a" }, messageId: "m1" });

    const ignored: SessionUpdate[] = [
      { sessionUpdate: "available_commands_update", availableCommands: [] },
      { sessionUpdate: "usage_update", used: 10, size: 100 },
      { sessionUpdate: "tool_call", toolCallId: "call_1", title: "Read file" },
      { sessionUpdate: "plan", entries: [{ content: "Do it", priority: "high", status: "pending" }] },
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "echo" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "image", data: "abc", mimeType: "image/png" } },
    ];
    for (const update of ignored) {
      expect(mapper.map(update)).toEqual([]);
    }

    // Ignored updates leave the open part untouched: the next chunk still continues it.
    const after = mapper.map({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "b" },
      messageId: "m1",
    });
    expect(after.map((part) => part.type)).toEqual(["text-delta"]);
  });
});

describe("mapStopReason", () => {
  it("maps every ACP stop reason, with unknown strings falling back to other", () => {
    expect(mapStopReason("end_turn")).toEqual({ unified: "stop", raw: "end_turn" });
    expect(mapStopReason("max_tokens")).toEqual({ unified: "length", raw: "max_tokens" });
    expect(mapStopReason("refusal")).toEqual({ unified: "content-filter", raw: "refusal" });
    expect(mapStopReason("max_turn_requests")).toEqual({ unified: "other", raw: "max_turn_requests" });
    expect(mapStopReason("cancelled")).toEqual({ unified: "other", raw: "cancelled" });
    expect(mapStopReason("future_reason")).toEqual({ unified: "other", raw: "future_reason" });
  });
});

describe("mapUsage", () => {
  const empty = {
    inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: undefined, text: undefined, reasoning: undefined },
  };

  it("maps the unstable usage fields and tolerates a missing usage", () => {
    // The stable PromptResponse has no usage field at all.
    expect(mapUsage({ stopReason: "end_turn" })).toStrictEqual(empty);
    expect(mapUsage({ stopReason: "end_turn", usage: null })).toStrictEqual(empty);

    expect(
      mapUsage({
        stopReason: "end_turn",
        usage: { totalTokens: 300, inputTokens: 200, outputTokens: 90 },
      }),
    ).toStrictEqual({
      inputTokens: { total: 200, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 90, text: undefined, reasoning: undefined },
    });

    expect(
      mapUsage({
        stopReason: "end_turn",
        usage: {
          totalTokens: 300,
          inputTokens: 200,
          outputTokens: 90,
          thoughtTokens: 25,
          cachedReadTokens: 120,
          cachedWriteTokens: 7,
        },
      }),
    ).toStrictEqual({
      inputTokens: { total: 200, noCache: undefined, cacheRead: 120, cacheWrite: 7 },
      outputTokens: { total: 90, text: undefined, reasoning: 25 },
    });
  });
});

describe("recorded Grok Build turn (real 1.0.106 recording)", () => {
  it("maps the real turn to one reasoning part and one text part, ignoring the other updates", () => {
    const mapper = createStreamMapper();
    const recorded = grokTurn.notifications.map((notification) => notification.update);
    const parts = [...recorded.flatMap((update) => mapper.map(update)), ...mapper.finish()];

    // The recording holds 4 available_commands_update, 1 config_option_update, 14 thought chunks,
    // 2 message chunks and 2 more available_commands_update; only the chunks produce parts.
    expect(parts.map((part) => part.type)).toEqual([
      "reasoning-start",
      "reasoning-delta", "reasoning-delta", "reasoning-delta", "reasoning-delta",
      "reasoning-delta", "reasoning-delta", "reasoning-delta", "reasoning-delta",
      "reasoning-delta", "reasoning-delta", "reasoning-delta", "reasoning-delta",
      "reasoning-delta", "reasoning-delta",
      "reasoning-end",
      "text-start",
      "text-delta", "text-delta",
      "text-end",
    ]);

    const started: string[] = [];
    const ended: string[] = [];
    const reasoning: string[] = [];
    const text: string[] = [];
    for (const part of parts) {
      if (part.type === "reasoning-start" || part.type === "text-start") started.push(part.id);
      if (part.type === "reasoning-end" || part.type === "text-end") ended.push(part.id);
      if (part.type === "reasoning-delta") reasoning.push(part.delta);
      if (part.type === "text-delta") text.push(part.delta);
    }
    expect(started).toEqual(["reasoning-0", "text-1"]);
    expect(ended).toEqual(["reasoning-0", "text-1"]);
    expect(reasoning.join("")).toBe("The user wants a simple hello in one short sentence, no tools.");
    expect(text.join("")).toBe("Hello.");
  });

  it("ends the recorded turn as stop", () => {
    expect(mapStopReason(grokTurn.result.stopReason)).toEqual({ unified: "stop", raw: "end_turn" });
  });

  it("maps the recorded usage from result._meta.usage", () => {
    expect(mapUsage(grokTurn.result)).toStrictEqual({
      inputTokens: { total: 13026, noCache: undefined, cacheRead: 1152, cacheWrite: 0 },
      outputTokens: { total: 16, text: undefined, reasoning: 14 },
      raw: grokTurn.result._meta?.usage,
    });
  });

  it("trusts only finite numbers in _meta.usage and falls back to result.usage when it is absent", () => {
    expect(
      mapUsage({
        stopReason: "end_turn",
        _meta: { usage: { inputTokens: "13026", outputTokens: Infinity, cachedReadTokens: 5 } },
      }),
    ).toStrictEqual({
      inputTokens: { total: undefined, noCache: undefined, cacheRead: 5, cacheWrite: undefined },
      outputTokens: { total: undefined, text: undefined, reasoning: undefined },
      raw: { inputTokens: "13026", outputTokens: Infinity, cachedReadTokens: 5 },
    });

    expect(
      mapUsage({
        stopReason: "end_turn",
        usage: { totalTokens: 10, inputTokens: 7, outputTokens: 3 },
        _meta: { totalTokens: 10 },
      }),
    ).toStrictEqual({
      inputTokens: { total: 7, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 3, text: undefined, reasoning: undefined },
    });
  });
});