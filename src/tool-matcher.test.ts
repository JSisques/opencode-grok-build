import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { describe, expect, it } from "vitest";
import type { HeldCall } from "./tool-bridge.js";
import { bridgeToolName, ToolCallMatcher } from "./tool-matcher.js";

function held(toolName: string, input: unknown = {}): HeldCall {
  return { toolName, input, signal: new AbortController().signal, resolve: () => {} };
}

function useTool(toolCallId: string, toolName: string | undefined, sessionUpdate: "tool_call" | "tool_call_update" = "tool_call"): SessionUpdate {
  const rawInput = toolName === undefined ? undefined : { variant: "UseTool", tool_name: toolName, tool_input: {} };
  return { sessionUpdate, toolCallId, title: "use_tool", ...(rawInput === undefined ? {} : { rawInput }) } as SessionUpdate;
}

describe("bridgeToolName", () => {
  it("strips the MCP server prefixes Grok may add", () => {
    expect(bridgeToolName("read")).toBe("read");
    expect(bridgeToolName("opencode__read")).toBe("read");
    expect(bridgeToolName("mcp__opencode__read")).toBe("read");
  });
});

describe("ToolCallMatcher (S4)", () => {
  it("matches an MCP call to the ACP tool_call that arrived before it", () => {
    const matcher = new ToolCallMatcher();
    expect(matcher.acp(useTool("call-1", "opencode__read"))).toBeUndefined();

    const call = held("read", { path: "a.txt" });
    expect(matcher.mcp(call)).toStrictEqual({ toolCallId: "call-1", toolName: "read", input: { path: "a.txt" }, call });
  });

  it("matches an ACP tool_call that arrives after the MCP call", () => {
    const matcher = new ToolCallMatcher();
    const call = held("read");
    expect(matcher.mcp(call)).toBeUndefined();
    expect(matcher.acp(useTool("call-1", "read"))).toStrictEqual({ toolCallId: "call-1", toolName: "read", input: {}, call });
  });

  it("matches by order: the oldest ACP tool_call with the same name wins", () => {
    const matcher = new ToolCallMatcher();
    matcher.acp(useTool("call-1", "read"));
    matcher.acp(useTool("call-2", "read"));

    expect(matcher.mcp(held("read"))?.toolCallId).toBe("call-1");
    expect(matcher.mcp(held("read"))?.toolCallId).toBe("call-2");
  });

  it("matches by tool name, dropping older ACP calls that never reached the bridge", () => {
    const matcher = new ToolCallMatcher();
    matcher.acp(useTool("denied", "bash"));
    matcher.acp(useTool("call-2", "read"));

    expect(matcher.mcp(held("read"))?.toolCallId).toBe("call-2");
    // `denied` was older than the match, so it can no longer be matched.
    expect(matcher.mcp(held("bash"))).toBeUndefined();
  });

  it("ignores ACP updates without a tool name, such as search_tool", () => {
    const matcher = new ToolCallMatcher();
    matcher.acp({ sessionUpdate: "tool_call", toolCallId: "search", title: "search_tool", rawInput: { query: "read" } } as SessionUpdate);
    matcher.acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } } as SessionUpdate);

    expect(matcher.mcp(held("read"))).toBeUndefined();
  });

  it("learns the tool name from a later tool_call_update of the same call", () => {
    const matcher = new ToolCallMatcher();
    matcher.acp(useTool("call-1", undefined));
    expect(matcher.acp(useTool("call-1", "read", "tool_call_update"))).toBeUndefined();

    expect(matcher.mcp(held("read"))?.toolCallId).toBe("call-1");
  });

  it("hands the waiting MCP call to its owner once, so it can be answered", () => {
    const matcher = new ToolCallMatcher();
    const call = held("read");
    matcher.mcp(call);

    expect(matcher.takeWaiting()).toBe(call);
    expect(matcher.takeWaiting()).toBeUndefined();
    // Taken: a later ACP tool_call no longer completes it.
    expect(matcher.acp(useTool("call-1", "read"))).toBeUndefined();
  });

  it("drops a waiting MCP call whose client went away instead of matching it", () => {
    const matcher = new ToolCallMatcher();
    const controller = new AbortController();
    matcher.mcp({ ...held("read"), signal: controller.signal });
    controller.abort();

    expect(matcher.acp(useTool("call-1", "read"))).toBeUndefined();
    expect(matcher.takeWaiting()).toBeUndefined();
  });

  it("does not match the same ACP tool_call twice", () => {
    const matcher = new ToolCallMatcher();
    matcher.acp(useTool("call-1", "read"));
    matcher.mcp(held("read"));
    // A repeated update for an already matched call is not a new call.
    matcher.acp(useTool("call-1", "read", "tool_call_update"));

    expect(matcher.mcp(held("read"))).toBeUndefined();
  });
});
