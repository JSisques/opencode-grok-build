import type { ContentBlock } from "@agentclientprotocol/sdk";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";

/**
 * Builds the ACP prompt for one turn: the text parts of the last user message,
 * in order. Grok keeps its own conversation per ACP session, so earlier turns,
 * system messages and tool parts are not resent here; system rules travel
 * through `_meta.rules` and tools are the bridge's job (issue #7).
 */
export function toAcpPrompt(prompt: LanguageModelV3Prompt): ContentBlock[] {
  const last = prompt.findLast((message) => message.role === "user");
  const blocks: ContentBlock[] = [];
  if (last?.role === "user") {
    for (const part of last.content) {
      if (part.type === "text") blocks.push({ type: "text", text: part.text });
    }
  }
  if (blocks.length === 0) throw new Error("No user text in prompt");
  return blocks;
}