import type { PermissionOption, RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { describe, expect, it } from "vitest";
import { answerPermission } from "./permissions.js";

const OPTIONS: PermissionOption[] = [
  { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
  { optionId: "always-allow", name: "Always allow", kind: "allow_always" },
  { optionId: "reject-once", name: "Reject", kind: "reject_once" },
];

/** The request Grok Build sends before a bridge tool call (ADR 0001, spike step 4). */
function useTool(toolName: string, options: PermissionOption[] = OPTIONS): RequestPermissionRequest {
  return {
    sessionId: "s1",
    toolCall: {
      toolCallId: "use-1",
      title: toolName,
      rawInput: { variant: "UseTool", tool_name: toolName, tool_input: { path: "a.txt" } },
    },
    options,
  };
}

/** The bridge tools listed for the current step. */
const LISTED = (name: string) => name === "read" || name === "bash";

const ALLOW_ONCE = { outcome: { outcome: "selected", optionId: "allow-once" } };
const REJECT_ONCE = { outcome: { outcome: "selected", optionId: "reject-once" } };
const CANCELLED = { outcome: { outcome: "cancelled" } };

describe("answerPermission", () => {
  it.each(["opencode__read", "mcp__opencode__bash"])("allows a bridge tool call (%s) once, never always", (name) => {
    expect(answerPermission(useTool(name), LISTED)).toEqual(ALLOW_ONCE);
  });

  it("denies a bridge tool call when the process has no tool bridge", () => {
    expect(answerPermission(useTool("opencode__read"), undefined)).toEqual(REJECT_ONCE);
  });

  it.each(["opencode__write", "mcp__opencode__write", "opencode__evil__read"])(
    "denies a bridge-prefixed tool the bridge does not list for this step (%s)",
    (name) => {
      expect(answerPermission(useTool(name), LISTED)).toEqual(REJECT_ONCE);
    },
  );

  it.each([
    ["a tool of another MCP server", useTool("github__create_issue")],
    ["a bare tool name", useTool("read")],
    ["the bridge prefix with no tool", useTool("opencode__")],
    ["a prefix that only looks like the bridge", useTool("opencode_evil__read")],
    ["a built-in tool", { sessionId: "s1", toolCall: { toolCallId: "c1", title: "shell", rawInput: { command: "rm -rf /" } }, options: OPTIONS }],
    [
      "a bridge name in the title only",
      { sessionId: "s1", toolCall: { toolCallId: "c1", title: "opencode__read", rawInput: { variant: "Shell", command: "ls" } }, options: OPTIONS },
    ],
    ["a bridge name outside a UseTool call", { ...useTool("opencode__read"), toolCall: { toolCallId: "c1", rawInput: { tool_name: "opencode__read" } } }],
  ])("denies %s with reject_once", (_label, request) => {
    expect(answerPermission(request as RequestPermissionRequest, LISTED)).toEqual(REJECT_ONCE);
  });

  it("cancels a denied request that offers no reject option, never allowing it", () => {
    const request = useTool("github__create_issue", [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }]);
    expect(answerPermission(request, LISTED)).toEqual(CANCELLED);
  });

  it("denies a bridge tool call that offers no allow_once option instead of allowing it always", () => {
    const request = useTool("opencode__read", [
      { optionId: "always-allow", name: "Always allow", kind: "allow_always" },
      { optionId: "reject-once", name: "Reject", kind: "reject_once" },
    ]);
    expect(answerPermission(request, LISTED)).toEqual(REJECT_ONCE);
  });

  it.each([
    ["no toolCall", { sessionId: "s1", options: OPTIONS }],
    ["a null rawInput", { sessionId: "s1", toolCall: { toolCallId: "c1", rawInput: null }, options: OPTIONS }],
    ["a non-string tool_name", { ...useTool("x"), toolCall: { toolCallId: "c1", rawInput: { variant: "UseTool", tool_name: 42 } } }],
  ])("denies a malformed tool call (%s) with reject_once", (_label, request) => {
    expect(answerPermission(request as unknown as RequestPermissionRequest, LISTED)).toEqual(REJECT_ONCE);
  });

  it.each([
    ["no params", undefined],
    ["null params", null],
    ["a string", "allow"],
    ["options that are not a list", { ...useTool("opencode__read"), options: { kind: "allow_once" } }],
    ["no options", { sessionId: "s1", toolCall: useTool("opencode__read").toolCall }],
    ["options with null entries", { ...useTool("opencode__read"), options: [null, { optionId: 7, kind: "allow_once" }] }],
  ])("cancels a malformed request (%s), never approving it", (_label, request) => {
    expect(answerPermission(request as unknown as RequestPermissionRequest, LISTED)).toEqual(CANCELLED);
  });

  it.each(["оpencode__read", "ｏpencode__read", " opencode__read", "OPENCODE__read", "mcp__opencode__"])(
    "denies a lookalike or empty bridge name (%s)",
    (name) => {
      expect(answerPermission(useTool(name), LISTED)).toEqual(REJECT_ONCE);
    },
  );

  it("never selects allow_always, even for a bridge tool that offers only that", () => {
    const request = useTool("opencode__read", [{ optionId: "always-allow", name: "Always allow", kind: "allow_always" }]);
    expect(answerPermission(request, LISTED)).toEqual(CANCELLED);
  });

  it("does not take the tool name from rawInput's prototype", () => {
    const rawInput = Object.create({ variant: "UseTool", tool_name: "opencode__read" }) as Record<string, unknown>;
    expect(rawInput.tool_name).toBe("opencode__read");
    const request = { ...useTool("x"), toolCall: { toolCallId: "c1", rawInput } };
    expect(answerPermission(request, LISTED)).toEqual(REJECT_ONCE);
  });

  it("does not read a __proto__ key as the tool call", () => {
    const rawInput = JSON.parse('{"__proto__":{"variant":"UseTool","tool_name":"opencode__read"}}');
    const request = { ...useTool("x"), toolCall: { toolCallId: "c1", rawInput } };
    expect(answerPermission(request, LISTED)).toEqual(REJECT_ONCE);
  });

  it("cancels a request whose listed-tools check throws", () => {
    const listed = () => {
      throw new Error("boom");
    };
    expect(answerPermission(useTool("opencode__read"), listed)).toEqual(CANCELLED);
  });

  it.each([
    [
      "options whose lookup throws",
      {
        ...useTool("opencode__read"),
        options: new Proxy([], {
          get() {
            throw new Error("boom");
          },
        }),
      },
    ],
    [
      "an optionId getter that throws",
      {
        ...useTool("opencode__read"),
        options: [
          {
            kind: "allow_once",
            get optionId(): never {
              throw new Error("boom");
            },
          },
        ],
      },
    ],
  ])("cancels a request with %s", (_label, request) => {
    expect(answerPermission(request as unknown as RequestPermissionRequest, LISTED)).toEqual(CANCELLED);
  });

  it("cancels a request whose fields throw when read", () => {
    const request = {
      sessionId: "s1",
      get toolCall(): never {
        throw new Error("boom");
      },
      options: OPTIONS,
    };
    expect(answerPermission(request as unknown as RequestPermissionRequest, LISTED)).toEqual(CANCELLED);
  });
});
