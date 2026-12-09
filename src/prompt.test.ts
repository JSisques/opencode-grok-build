import { describe, expect, it } from "vitest";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { toAcpPrompt } from "./prompt.js";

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