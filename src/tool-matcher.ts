import type { SessionUpdate } from "@agentclientprotocol/sdk";
import type { HeldCall } from "./tool-bridge.js";

/** A held bridge call paired with the ACP `tool_call` that announced it (issue #7, S4). */
export interface MatchedCall {
  /** The ACP `toolCallId`, used as the tool call ID OpenCode sees. */
  readonly toolCallId: string;
  readonly toolName: string;
  /** The `tools/call` arguments: what the bridge will run, so they win over the ACP `rawInput`. */
  readonly input: unknown;
  readonly call: HeldCall;
}

const PREFIXES = ["mcp__opencode__", "opencode__"];

/** The OpenCode tool name inside a Grok tool name, which may carry the MCP server prefix. */
export function bridgeToolName(name: string): string {
  const prefix = PREFIXES.find((candidate) => name.startsWith(candidate));
  return prefix === undefined ? name : name.slice(prefix.length);
}

/**
 * Pairs ACP `tool_call` updates with held MCP `tools/call` requests. The MCP request carries no ACP ID,
 * so calls are matched by order and tool name, one at a time (ADR 0001, spike step 3). Either side may
 * arrive first; `acp` and `mcp` return the pair once both are known.
 */
export class ToolCallMatcher {
  /** ACP tool calls not matched yet, oldest first; `name` is unknown until an update carries it. */
  private readonly announced: { id: string; name: string | undefined }[] = [];
  private readonly matched = new Set<string>();
  private waiting: HeldCall | undefined;

  /** Records an ACP session update; returns a pair when it completes the waiting MCP call. */
  acp(update: SessionUpdate): MatchedCall | undefined {
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return undefined;
    const id = update.toolCallId;
    if (this.matched.has(id)) return undefined;
    const name = toolNameOf(update.rawInput);
    const known = this.announced.find((entry) => entry.id === id);
    if (known === undefined) this.announced.push({ id, name });
    else if (name !== undefined) known.name = name;

    const waiting = this.waiting;
    if (waiting === undefined) return undefined;
    // Its client went away: a match would make OpenCode run a tool whose result nobody reads.
    if (waiting.signal.aborted) {
      this.waiting = undefined;
      return undefined;
    }
    const match = this.take(waiting.toolName);
    if (match === undefined) return undefined;
    this.waiting = undefined;
    return match(waiting);
  }

  /** Records a held MCP call; returns a pair when an ACP tool call already announced it. */
  mcp(call: HeldCall): MatchedCall | undefined {
    const match = this.take(call.toolName);
    if (match !== undefined) return match(call);
    this.waiting = call;
    return undefined;
  }

  /** Removes and returns the MCP call still waiting for its ACP `tool_call`, so its owner can answer it. */
  takeWaiting(): HeldCall | undefined {
    const waiting = this.waiting;
    this.waiting = undefined;
    return waiting;
  }

  /** Takes the oldest announced call with `toolName`, dropping older ones: they never reached the bridge. */
  private take(toolName: string): ((call: HeldCall) => MatchedCall) | undefined {
    const index = this.announced.findIndex((entry) => entry.name !== undefined && bridgeToolName(entry.name) === toolName);
    if (index === -1) return undefined;
    const dropped = this.announced.splice(0, index + 1);
    for (const entry of dropped) this.matched.add(entry.id);
    const id = dropped[index]!.id;
    return (call) => ({ toolCallId: id, toolName: call.toolName, input: call.input, call });
  }
}

function toolNameOf(rawInput: unknown): string | undefined {
  if (typeof rawInput !== "object" || rawInput === null) return undefined;
  const name = (rawInput as { tool_name?: unknown }).tool_name;
  return typeof name === "string" && name !== "" ? name : undefined;
}
