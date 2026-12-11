import { describe, expect, it } from "vitest";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { toAcpPrompt, toCallToolResult, trailingToolResults } from "./prompt.js";

describe("trailingToolResults (S3)", () => {
  const result = (toolCallId: string, value: string) => ({
    type: "tool-result" as const,
    toolCallId,
    toolName: "read",
    output: { type: "text" as const, value },
  });

  it("returns the tool results after the last assistant message, in order", () => {
    const prompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "read a" }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "read", input: {} }] },
      { role: "tool", content: [result("c1", "A")] },
      { role: "tool", content: [result("c2", "B")] },
    ];

    expect(trailingToolResults(prompt).map((part) => part.toolCallId)).toStrictEqual(["c1", "c2"]);
  });

  it("returns nothing when the prompt ends with a user message", () => {
    const prompt: LanguageModelV3Prompt = [
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "read", input: {} }] },
      { role: "tool", content: [result("c1", "A")] },
      { role: "user", content: [{ type: "text", text: "never mind" }] },
    ];

    expect(trailingToolResults(prompt)).toStrictEqual([]);
    expect(trailingToolResults([])).toStrictEqual([]);
  });
});

describe("toCallToolResult (S3)", () => {
  it("maps text and json outputs to MCP text content", () => {
    expect(toCallToolResult({ type: "text", value: "hello" })).toStrictEqual({ content: [{ type: "text", text: "hello" }] });
    expect(toCallToolResult({ type: "json", value: { a: 1 } })).toStrictEqual({ content: [{ type: "text", text: '{"a":1}' }] });
  });

  it("marks error and denied outputs as MCP errors", () => {
    expect(toCallToolResult({ type: "error-text", value: "boom" })).toStrictEqual({
      content: [{ type: "text", text: "boom" }],
      isError: true,
    });
    expect(toCallToolResult({ type: "error-json", value: { code: 1 } })).toStrictEqual({
      content: [{ type: "text", text: '{"code":1}' }],
      isError: true,
    });
    expect(toCallToolResult({ type: "execution-denied", reason: "user said no" })).toStrictEqual({
      content: [{ type: "text", text: "Tool execution denied: user said no" }],
      isError: true,
    });
    expect(toCallToolResult({ type: "execution-denied" })).toStrictEqual({
      content: [{ type: "text", text: "Tool execution denied" }],
      isError: true,
    });
  });

  it("maps content outputs: text, images, and a note for parts MCP cannot carry", () => {
    expect(
      toCallToolResult({
        type: "content",
        value: [
          { type: "text", text: "see image" },
          { type: "file-data", data: "aGVsbG8=", mediaType: "image/png" },
          { type: "file-url", url: "https://example.com/a.pdf" },
        ],
      }),
    ).toStrictEqual({
      content: [
        { type: "text", text: "see image" },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
        { type: "text", text: "[file-url output omitted]" },
      ],
    });
  });
});

describe("toAcpPrompt", () => {
  it("returns the text parts of the last user message as text blocks, in order", () => {
    const prompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "earlier question" }] },
      { role: "assistant", content: [{ type: "text", text: "earlier answer" }] },
      {
        role: "user",
        content: [
          { type: "text", text: "one" },
          { type: "text", text: "two" },
          { type: "text", text: "three" },
        ],
      },
    ];

    expect(toAcpPrompt(prompt)).toEqual([
      { type: "text", text: "one" },
      { type: "text", text: "two" },
      { type: "text", text: "three" },
    ]);
  });

  it("does not send earlier turns, system messages or assistant and tool messages", () => {
    const prompt: LanguageModelV3Prompt = [
      { role: "system", content: "You are a coding agent." },
      { role: "user", content: [{ type: "text", text: "old question" }] },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "thinking" },
          { type: "text", text: "old answer" },
          { type: "tool-call", toolCallId: "call_1", toolName: "read", input: {} },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call_1",
            toolName: "read",
            output: { type: "text", value: "file contents" },
          },
        ],
      },
      { role: "user", content: [{ type: "text", text: "new question" }] },
    ];

    expect(toAcpPrompt(prompt)).toEqual([{ type: "text", text: "new question" }]);
  });

  it("skips non-text parts in the user message", () => {
    const prompt: LanguageModelV3Prompt = [
      {
        role: "user",
        content: [
          { type: "file", data: "aGVsbG8=", mediaType: "image/png" },
          { type: "text", text: "what is this?" },
        ],
      },
    ];

    expect(toAcpPrompt(prompt)).toEqual([{ type: "text", text: "what is this?" }]);
  });

  it("throws when there is no user message or the last one has no text", () => {
    expect(() => toAcpPrompt([])).toThrow("No user text in prompt");
    expect(() => toAcpPrompt([{ role: "system", content: "rules" }])).toThrow("No user text in prompt");
    // The last user message wins: an earlier one with text does not rescue it.
    expect(() =>
      toAcpPrompt([
        { role: "user", content: [{ type: "text", text: "old" }] },
        { role: "user", content: [{ type: "file", data: "x", mediaType: "image/png" }] },
      ]),
    ).toThrow("No user text in prompt");
  });
});